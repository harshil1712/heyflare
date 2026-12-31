// Storing mail in a mailbox, one message at a time: receiveMessage for inbound, recordSent for my own.
import type { Env } from "./env";
import type { AccountRow, ThreadRow } from "./db";
import { uid, now, inClause, safeJson, senderStatuses, domainAccounts } from "./db";
import { stripSubjectPrefixes, type ParsedMessage } from "./mime";
import { stripTrackers, htmlToText } from "./sanitize";
import { attachmentKey } from "./blobs";
import { triage, type Triage, type TriageLabel } from "./ai/triage";
import { notifyNewMail } from "./push";
import type { Address, UserSettings } from "@shared/types";

/** D1 rows are capped at 2 MB; together with the HTML cap in sanitize.ts this stays under it. */
const TEXT_MAX = 100_000;

/** What a new message decides about its thread; the rest follows from the message itself. */
type ThreadDecision = Pick<ThreadRow, "bucket" | "unread" | "is_sent_only" | "label_id" | "label_source" | "important" | "important_source" | "spam_score">;

function mergeParticipants(existing: Address[], extra: Address[]): Address[] {
  const map = new Map(existing.map((a) => [a.email, a]));
  for (const a of extra) if (a.email && !map.get(a.email)?.name) map.set(a.email, a);
  return [...map.values()];
}

/** The thread this message replies to, via In-Reply-To / References. */
async function findThread(db: D1Database, accountId: string, p: ParsedMessage): Promise<ThreadRow | null> {
  const ids = [p.inReplyTo, ...p.references.split(/\s+/)].filter(Boolean);
  if (!ids.length) return null;
  const inc = inClause(ids);
  return db
    .prepare(
      `SELECT t.* FROM messages m JOIN threads t ON t.id = m.thread_id
       WHERE m.account_id = ? AND m.message_id_header IN ${inc.sql} ORDER BY m.date DESC LIMIT 1`
    )
    .bind(accountId, ...inc.params)
    .first<ThreadRow>();
}

/** Insert or refresh a contact. A status is a decision and replaces the stored one; without it the stored one stays. */
function upsertContact(db: D1Database, accountId: string, a: Address, date: number, status?: "allowed"): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO contacts (id, account_id, email, name, screen_status, screened_at, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, email) DO UPDATE SET
         name = CASE WHEN contacts.name = '' THEN excluded.name ELSE contacts.name END,
         ${status ? "screen_status = excluded.screen_status, screened_at = excluded.screened_at," : ""}
         last_seen_at = MAX(contacts.last_seen_at, excluded.last_seen_at)`
    )
    .bind(uid(), accountId, a.email, a.name, status ?? "pending", status ? date : null, date, date);
}

async function classify(env: Env, account: AccountRow, p: ParsedMessage): Promise<Triage | null> {
  const user = await env.DB.prepare(`SELECT settings_json FROM users WHERE id = ?`).bind(account.user_id).first<{ settings_json: string }>();
  if (safeJson<UserSettings>(user?.settings_json, {}).triage === false) return null;
  const labels = await env.DB.prepare(`SELECT id, name, description FROM labels WHERE user_id = ? ORDER BY position ASC`).bind(account.user_id).all<TriageLabel>();
  return triage(env, p, account.email, labels.results);
}

/**
 * Store a message with its thread, contacts and attachments in one D1 batch, so a failed delivery
 * leaves nothing behind and the sender's retry starts clean.
 */
async function store(
  env: Env,
  account: AccountRow,
  p: ParsedMessage,
  opts: { thread: ThreadRow | null; fromMe: boolean; decision: ThreadDecision; contacts: D1PreparedStatement[] }
): Promise<{ id: string; subject: string }> {
  const db = env.DB;
  const { thread, fromMe, decision: d } = opts;
  const t = now();
  const { html, trackers } = stripTrackers(p.html);
  const snippet = p.text.replace(/\s+/g, " ").trim().slice(0, 200);
  const threadId = thread?.id ?? uid();
  const messageRowId = uid();
  const subject = thread?.subject || stripSubjectPrefixes(p.subject);
  const participants = mergeParticipants(safeJson<Address[]>(thread?.participants_json, []), [p.from, ...p.to, ...p.cc]);
  const hasFiles = p.attachments.some((a) => !a.isInline);
  // Mail can arrive out of order: only the newest message sets the preview.
  const preview = !thread || p.date >= thread.last_message_at ? { snippet, email: p.from.email, name: p.from.name } : { snippet: thread.snippet, email: thread.last_from_email, name: thread.last_from_name };

  const stmts = [...opts.contacts];
  if (!thread) {
    stmts.push(
      db.prepare(`INSERT INTO threads (id, account_id, gmail_thread_id, first_message_at, last_message_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(threadId, account.id, threadId, p.date, p.date, t, t)
    );
  }
  stmts.push(
    db
      .prepare(
        `UPDATE threads SET subject = ?, snippet = ?, last_from_email = ?, last_from_name = ?, participants_json = ?,
           has_attachments = MAX(has_attachments, ?), message_count = message_count + 1,
           first_message_at = MIN(first_message_at, ?), last_message_at = MAX(last_message_at, ?),
           bucket = ?, unread = ?, is_sent_only = ?, label_id = ?, label_source = ?, important = ?, important_source = ?, spam_score = ?,
           updated_at = ?
         WHERE id = ?`
      )
      .bind(
        subject, preview.snippet, preview.email, preview.name, JSON.stringify(participants),
        hasFiles ? 1 : 0, p.date, p.date,
        d.bucket, d.unread, d.is_sent_only, d.label_id, d.label_source, d.important, d.important_source, d.spam_score,
        t, threadId
      ),
    db
      .prepare(
        `INSERT INTO messages (id, account_id, thread_id, gmail_message_id, from_email, from_name, to_json, cc_json, bcc_json, reply_to, subject, date, snippet, text_body, html_body, is_from_me, unread, message_id_header, in_reply_to, references_header, list_unsubscribe, has_attachments, trackers_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        // gmail_message_id is unique per mailbox, which is what stops a redelivery being stored twice.
        messageRowId, account.id, threadId, p.messageId || uid(), p.from.email, p.from.name,
        JSON.stringify(p.to), JSON.stringify(p.cc), JSON.stringify(p.bcc), p.replyTo, p.subject, p.date, snippet, p.text.slice(0, TEXT_MAX), html,
        fromMe ? 1 : 0, fromMe ? 0 : 1, p.messageId, p.inReplyTo, p.references.slice(0, 8000), p.listUnsubscribe.slice(0, 2000),
        p.attachments.length ? 1 : 0, JSON.stringify(trackers), t
      )
  );
  // Bytes go to R2 before the rows that point at them.
  for (const a of p.attachments) {
    const id = uid();
    await env.ATTACHMENTS.put(attachmentKey(account.id, id), a.bytes);
    stmts.push(
      db.prepare(`INSERT INTO attachments (id, account_id, message_id, thread_id, gmail_attachment_id, filename, mime_type, size, content_id, is_inline, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, account.id, messageRowId, threadId, id, a.filename, a.mimeType, a.bytes.byteLength, a.contentId, a.isInline ? 1 : 0, p.date)
    );
  }
  await db.batch(stmts);
  return { id: threadId, subject };
}

/** Deliver an inbound message. Returns the thread id, or null when this Message-ID is already stored. */
export async function receiveMessage(env: Env, account: AccountRow, parsed: ParsedMessage): Promise<string | null> {
  const db = env.DB;
  const p = { ...parsed, text: parsed.text || htmlToText(parsed.html) };
  if (p.messageId && (await db.prepare(`SELECT 1 FROM messages WHERE account_id = ? AND gmail_message_id = ?`).bind(account.id, p.messageId).first())) return null;

  const thread = await findThread(db, account.id, p);
  // From is easy to forge, so an address of mine never counts as an allowed or blocked sender here.
  const mine = (await domainAccounts(db, account.user_id)).some((a) => a.email === p.from.email);
  const status = mine ? "pending" : (await senderStatuses(db, account.user_id, [p.from.email])).get(p.from.email) ?? "pending";

  const verdict = status === "blocked" ? null : await classify(env, account, p);
  const triaged = verdict !== null && verdict.spamScore !== null;
  // The filter only judges unknown senders, and never a conversation I have taken part in.
  const aiSpam =
    !!verdict?.spam && status === "pending" && !(thread && (await db.prepare(`SELECT 1 FROM messages WHERE thread_id = ? AND is_from_me = 1 LIMIT 1`).bind(thread.id).first()));
  const spam = status === "blocked" || aiSpam || (thread?.bucket === "spam" && status !== "allowed");
  const setImportant = triaged && thread?.important_source !== "user";
  const setLabel = !!verdict?.labelId && thread?.label_source !== "user";

  const stored = await store(env, account, p, {
    thread,
    fromMe: false,
    contacts: p.from.email ? [upsertContact(db, account.id, p.from, p.date)] : [],
    decision: {
      bucket: spam ? "spam" : "inbox",
      unread: 1,
      is_sent_only: 0,
      label_id: setLabel ? verdict.labelId : (thread?.label_id ?? null),
      label_source: setLabel ? "auto" : (thread?.label_source ?? null),
      important: setImportant ? Number(verdict.important) : (thread?.important ?? 0),
      important_source: setImportant ? "auto" : (thread?.important_source ?? null),
      spam_score: triaged ? verdict.spamScore : (thread?.spam_score ?? null),
    },
  });

  if (!spam) {
    await notifyNewMail(env, account.user_id, { id: stored.id, subject: stored.subject, from: p.from.name || p.from.email, mailbox: account.email }).catch((e) =>
      console.warn(JSON.stringify({ src: "push", message: (e as Error).message }))
    );
  }
  return stored.id;
}

/** Keep a copy of mail I sent, in the conversation it answers or a new one. */
export async function recordSent(env: Env, account: AccountRow, p: ParsedMessage, threadId: string | null): Promise<void> {
  const db = env.DB;
  const thread = threadId ? await db.prepare(`SELECT * FROM threads WHERE id = ? AND account_id = ?`).bind(threadId, account.id).first<ThreadRow>() : null;
  const pinned = thread?.important_source === "user";
  await store(env, account, p, {
    thread,
    fromMe: true,
    // Anyone I write to is allowed, even if they were blocked before.
    contacts: [...p.to, ...p.cc, ...p.bcc].filter((a) => a.email !== account.email).map((a) => upsertContact(db, account.id, a, p.date, "allowed")),
    decision: {
      bucket: thread?.bucket ?? "inbox",
      unread: 0,
      is_sent_only: thread?.is_sent_only ?? 1,
      label_id: thread?.label_id ?? null,
      label_source: thread?.label_source ?? null,
      // Answered mail no longer needs attention, unless I marked it myself.
      important: pinned ? thread.important : 0,
      important_source: pinned ? "user" : "auto",
      spam_score: thread?.spam_score ?? null,
    },
  });
}
