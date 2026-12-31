// Inbound ingest for domain mailboxes: dedupe → sender screening → optional AI triage → store.
import type { Env } from "./env";
import type { AccountRow, ContactRow, LabelRow, ThreadRow } from "./db";
import { uid, now, inClause, senderStatuses, safeJson, runBatch, logSync } from "./db";
import { stripSubjectPrefixes, type ParsedMessage } from "./mime";
import { stripTrackers, htmlToText } from "./sanitize";
import { triage, type TriageLabel } from "./ai/triage";
import type { Address, Folder, SenderStatus, UserSettings } from "@shared/types";

function unionParticipants(existing: Address[], extra: Address[]): Address[] {
  const map = new Map<string, Address>();
  for (const a of existing) if (a.email) map.set(a.email, a);
  for (const a of extra) {
    if (!a.email) continue;
    const cur = map.get(a.email);
    if (!cur) map.set(a.email, a);
    else if (!cur.name && a.name) map.set(a.email, a);
  }
  return [...map.values()];
}

interface ContactState extends ContactRow {
  _dirty: boolean;
  _new: boolean;
}
interface ThreadState extends ThreadRow {
  _dirty: boolean;
  _new: boolean;
  /** Got an incoming message in this ingest → push candidate. */
  _incoming?: boolean;
  /** Already contains a message from me (known without a query for new threads). */
  _hasFromMe?: boolean;
}

async function loadExistingMessageIds(db: D1Database, accountId: string, externalIds: string[]): Promise<Set<string>> {
  const set = new Set<string>();
  if (!externalIds.length) return set;
  const inc = inClause(externalIds);
  const r = await db
    .prepare(`SELECT gmail_message_id FROM messages WHERE account_id = ? AND gmail_message_id IN ${inc.sql}`)
    .bind(accountId, ...inc.params)
    .all<{ gmail_message_id: string }>();
  for (const row of r.results) set.add(row.gmail_message_id);
  return set;
}

async function loadThreads(db: D1Database, accountId: string, threadKeys: string[]): Promise<Map<string, ThreadState>> {
  const map = new Map<string, ThreadState>();
  if (!threadKeys.length) return map;
  const inc = inClause(threadKeys);
  const r = await db
    .prepare(`SELECT * FROM threads WHERE account_id = ? AND gmail_thread_id IN ${inc.sql}`)
    .bind(accountId, ...inc.params)
    .all<ThreadRow>();
  for (const row of r.results) map.set(row.gmail_thread_id, { ...row, _dirty: false, _new: false });
  return map;
}

async function loadContacts(db: D1Database, accountId: string, emails: string[]): Promise<Map<string, ContactState>> {
  const map = new Map<string, ContactState>();
  if (!emails.length) return map;
  const inc = inClause(emails);
  const r = await db
    .prepare(`SELECT * FROM contacts WHERE account_id = ? AND email IN ${inc.sql}`)
    .bind(accountId, ...inc.params)
    .all<ContactRow>();
  for (const row of r.results) map.set(row.email, { ...row, _dirty: false, _new: false });
  return map;
}

function getOrCreateContact(map: Map<string, ContactState>, accountId: string, a: Address, t: number): ContactState {
  let c = map.get(a.email);
  if (!c) {
    c = {
      id: uid(),
      account_id: accountId,
      email: a.email,
      name: a.name ?? "",
      screen_status: "pending",
      screened_at: null,
      first_seen_at: t,
      last_seen_at: t,
      message_count: 0,
      _dirty: true,
      _new: true,
    };
    map.set(a.email, c);
  }
  return c;
}

export interface IngestResult {
  added: number;
  threadIds: string[];
}

/** Every domain mailbox address the owner has — mail from one of them counts as allowed. */
async function ownerMailboxEmails(db: D1Database, userId: string): Promise<Set<string>> {
  const rows = await db.prepare(`SELECT email FROM accounts WHERE user_id = ? AND provider = 'domain'`).bind(userId).all<{ email: string }>();
  return new Set(rows.results.map((r) => r.email.toLowerCase()));
}

async function ownerLabels(db: D1Database, userId: string): Promise<TriageLabel[]> {
  const rows = await db.prepare(`SELECT id, name, description FROM labels WHERE user_id = ? ORDER BY position ASC`).bind(userId).all<LabelRow>();
  return rows.results;
}

/** Whether the stored thread already holds a message from me (checked lazily, cached on the state). */
async function threadHasFromMe(db: D1Database, th: ThreadState): Promise<boolean> {
  if (th._hasFromMe !== undefined) return th._hasFromMe;
  th._hasFromMe =
    (await db.prepare(`SELECT 1 AS x FROM messages WHERE thread_id = ? AND is_from_me = 1 LIMIT 1`).bind(th.id).first<{ x: number }>()) !== null;
  return th._hasFromMe;
}

/**
 * Store already-parsed messages into a domain mailbox. Idempotent via the
 * (account_id, gmail_message_id) unique key; `threadId` groups messages into threads.
 */
export async function ingestParsed(env: Env, account: AccountRow, parsed: ParsedMessage[]): Promise<IngestResult> {
  const db = env.DB;
  const t0 = now();
  if (!parsed.length) return { added: 0, threadIds: [] };

  const existing = await loadExistingMessageIds(
    db,
    account.id,
    parsed.map((p) => p.externalId)
  );
  const fresh = parsed.filter((p) => p.externalId && !existing.has(p.externalId));
  if (!fresh.length) return { added: 0, threadIds: [] };
  fresh.sort((a, b) => a.date - b.date);

  const myEmail = account.email.toLowerCase();
  const threadMap = await loadThreads(db, account.id, [...new Set(fresh.map((p) => p.threadId))]);
  const emails = new Set<string>();
  for (const p of fresh) {
    if (p.from.email) emails.add(p.from.email);
    for (const a of [...p.to, ...p.cc]) if (a.email) emails.add(a.email);
  }
  emails.delete(myEmail);
  const contactMap = await loadContacts(db, account.id, [...emails]);
  // Sender decisions are owner-wide (latest screened_at wins); contact rows stay per-mailbox.
  const ownerStatuses = await senderStatuses(db, account.user_id, [...emails]);

  const user = await db.prepare(`SELECT settings_json FROM users WHERE id = ?`).bind(account.user_id).first<{ settings_json: string }>();
  const settings = safeJson<UserSettings>(user?.settings_json, {});
  const triageOn = settings.triage !== false;
  const [ownEmails, labels] = await Promise.all([ownerMailboxEmails(db, account.user_id), triageOn ? ownerLabels(db, account.user_id) : Promise.resolve([])]);

  const stmts: D1PreparedStatement[] = [];
  const touchedThreads = new Set<string>();
  let added = 0;

  for (const p of fresh) {
    // Inbound mail is never "from me" — a spoofed owner address is just another pending sender.
    const fromMe = p.isFromMe;
    const { html: rawHtml, trackers } = stripTrackers(p.html);
    const html = p.html.length > 1_500_000 ? "" : rawHtml; // D1 rows can't hold giant bodies; keep the text
    const text = p.text || (html ? htmlToText(html) : "");
    const subjectClean = stripSubjectPrefixes(p.subject);

    // Contacts: track the sender; recipients of my mail are implicitly allowed.
    let sender: ContactState | null = null;
    let senderStatus: SenderStatus = "pending";
    if (!fromMe && p.from.email) {
      sender = getOrCreateContact(contactMap, account.id, p.from, p.date);
      sender.message_count += 1;
      sender.last_seen_at = Math.max(sender.last_seen_at, p.date);
      sender.first_seen_at = Math.min(sender.first_seen_at, p.date);
      if (!sender.name && p.from.name) sender.name = p.from.name;
      sender._dirty = true;
      // An address one of my mailboxes sends from never earns an allow/block decision on inbound.
      senderStatus = ownEmails.has(p.from.email) ? "pending" : ownerStatuses.get(p.from.email) ?? "pending";
    }
    if (fromMe) {
      for (const a of [...p.to, ...p.cc, ...p.bcc]) {
        if (!a.email || a.email === myEmail) continue;
        const c = getOrCreateContact(contactMap, account.id, a, p.date);
        c.last_seen_at = Math.max(c.last_seen_at, p.date);
        if (!c.name && a.name) c.name = a.name;
        // Anyone I write to is allowed, even if they were blocked before.
        c.screen_status = "allowed";
        c.screened_at = p.date;
        c._dirty = true;
      }
    }

    // AI triage for incoming mail: once per delivered message, after dedupe, before storing.
    // Blocked senders skip it entirely; mail I send never triggers it.
    let tri = { spam: false, spamScore: null as number | null, important: false, labelId: null as string | null };
    let blocked = senderStatus === "blocked";
    if (!fromMe && !blocked && triageOn) {
      tri = await triage(env, p, myEmail, labels);
    }
    const triaged = tri.spamScore !== null;

    // Thread
    let th = threadMap.get(p.threadId);
    const participants: Address[] = [p.from, ...p.to, ...p.cc].filter((a) => a.email);
    // The AI spam verdict only applies to a pending sender on a thread with no message from me.
    const aiSpam = tri.spam && senderStatus === "pending" && !(th && (await threadHasFromMe(db, th)));
    const goSpam = blocked || aiSpam;
    if (!th) {
      const bucket: Folder = goSpam ? "spam" : "inbox";
      th = {
        id: uid(),
        account_id: account.id,
        gmail_thread_id: p.threadId,
        subject: subjectClean,
        custom_subject: null,
        snippet: p.snippet,
        bucket,
        unread: fromMe ? 0 : p.unread ? 1 : 0,
        merged_into: null,
        note: "",
        has_attachments: p.attachments.some((a) => !a.isInline) ? 1 : 0,
        participants_json: JSON.stringify(unionParticipants([], participants)),
        last_from_email: p.from.email,
        last_from_name: p.from.name,
        message_count: 1,
        first_message_at: p.date,
        last_message_at: p.date,
        is_sent_only: fromMe ? 1 : 0,
        label_id: null,
        label_source: null,
        important: 0,
        important_source: null,
        spam_score: null,
        created_at: t0,
        updated_at: t0,
        _dirty: true,
        _new: true,
        _incoming: !fromMe,
        _hasFromMe: fromMe,
      };
      threadMap.set(p.threadId, th);
    } else {
      th._dirty = true;
      th.message_count += 1;
      th.updated_at = t0;
      if (!th.subject && subjectClean) th.subject = subjectClean;
      th.has_attachments = th.has_attachments || (p.attachments.some((a) => !a.isInline) ? 1 : 0);
      th.participants_json = JSON.stringify(unionParticipants(safeJson<Address[]>(th.participants_json, []), participants));
      th.first_message_at = Math.min(th.first_message_at, p.date);
      const isNewest = p.date >= th.last_message_at;
      if (isNewest) {
        th.last_message_at = p.date;
        th.snippet = p.snippet;
        th.last_from_email = p.from.email;
        th.last_from_name = p.from.name;
      }
      if (!fromMe) {
        th.is_sent_only = 0;
        th._incoming = true;
        if (p.unread) th.unread = 1;
        if (goSpam) {
          th.bucket = "spam";
        } else if (th.bucket === "spam") {
          if (senderStatus === "allowed") th.bucket = "inbox"; // stays in spam otherwise
        } else {
          // New incoming mail returns archived and trashed threads to the inbox.
          th.bucket = "inbox";
        }
      } else {
        th._hasFromMe = true;
        // Mail I send is handled: read, and auto-importance clears (a user-set flag stays).
        th.unread = 0;
        if (th.important_source !== "user") {
          th.important = 0;
          th.important_source = "auto";
        }
      }
    }
    if (triaged && !fromMe) {
      th.spam_score = tri.spamScore;
      if (th.important_source !== "user") {
        th.important = tri.important ? 1 : 0;
        th.important_source = "auto";
      }
      if (th.label_source !== "user" && tri.labelId) {
        th.label_id = tri.labelId;
        th.label_source = "auto";
      }
    }
    touchedThreads.add(th.id);

    // Message row
    const msgId = uid();
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO messages (id, account_id, thread_id, gmail_message_id, from_email, from_name, to_json, cc_json, bcc_json, reply_to, subject, date, snippet, text_body, html_body, is_from_me, unread, message_id_header, in_reply_to, references_header, list_unsubscribe, gmail_labels_json, has_attachments, trackers_json, size_estimate, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          msgId,
          account.id,
          th.id,
          p.externalId,
          p.from.email,
          p.from.name,
          JSON.stringify(p.to),
          JSON.stringify(p.cc),
          JSON.stringify(p.bcc),
          p.replyTo,
          p.subject,
          p.date,
          p.snippet,
          text.slice(0, 200_000),
          html,
          fromMe ? 1 : 0,
          !fromMe && p.unread ? 1 : 0,
          p.messageId,
          p.inReplyTo,
          p.references.slice(0, 8000),
          p.listUnsubscribe.slice(0, 2000),
          "[]",
          p.attachments.length ? 1 : 0,
          JSON.stringify(trackers),
          p.sizeEstimate,
          t0
        )
    );
    for (const a of p.attachments) {
      const attId = uid();
      let r2Key: string | null = null;
      let storeInD1 = false;
      if (a.blob) {
        const { putAttachmentBlob } = await import("./blobs");
        const placed = await putAttachmentBlob(env, account.id, attId, a.blob);
        r2Key = placed.r2Key;
        storeInD1 = placed.storeInD1;
      }
      // attachments row first — attachment_blobs references it (FK).
      stmts.push(
        db
          .prepare(
            `INSERT INTO attachments (id, account_id, message_id, thread_id, gmail_attachment_id, filename, mime_type, size, content_id, is_inline, created_at, r2_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(attId, account.id, msgId, th.id, a.attachmentId || attId, a.filename, a.mimeType, a.size, a.contentId, a.isInline ? 1 : 0, p.date, r2Key)
      );
      if (a.blob && storeInD1) {
        stmts.push(db.prepare(`INSERT INTO attachment_blobs (attachment_id, data, created_at) VALUES (?, ?, ?)`).bind(attId, a.blob, t0));
      }
    }
    added++;
  }

  // Contacts upsert
  const contactStmts: D1PreparedStatement[] = [];
  for (const c of contactMap.values()) {
    if (!c._dirty) continue;
    contactStmts.push(
      db
        .prepare(
          `INSERT INTO contacts (id, account_id, email, name, screen_status, screened_at, first_seen_at, last_seen_at, message_count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_id, email) DO UPDATE SET
             name = CASE WHEN contacts.name = '' THEN excluded.name ELSE contacts.name END,
             screen_status = CASE WHEN contacts.screen_status = 'pending' OR excluded.screen_status = 'allowed' THEN excluded.screen_status ELSE contacts.screen_status END,
             screened_at = COALESCE(excluded.screened_at, contacts.screened_at),
             first_seen_at = MIN(contacts.first_seen_at, excluded.first_seen_at),
             last_seen_at = MAX(contacts.last_seen_at, excluded.last_seen_at),
             message_count = excluded.message_count`
        )
        .bind(c.id, c.account_id, c.email, c.name, c.screen_status, c.screened_at, c.first_seen_at, c.last_seen_at, c.message_count)
    );
  }
  // Threads upsert
  const threadStmts: D1PreparedStatement[] = [];
  for (const th of threadMap.values()) {
    if (!th._dirty) continue;
    if (th._new) {
      threadStmts.push(
        db
          .prepare(
            `INSERT INTO threads (id, account_id, gmail_thread_id, subject, custom_subject, snippet, bucket, unread, merged_into, note, has_attachments, participants_json, last_from_email, last_from_name, message_count, first_message_at, last_message_at, is_sent_only, label_id, label_source, important, important_source, spam_score, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            th.id, th.account_id, th.gmail_thread_id, th.subject, th.custom_subject, th.snippet, th.bucket, th.unread,
            th.merged_into, th.note, th.has_attachments, th.participants_json, th.last_from_email, th.last_from_name, th.message_count,
            th.first_message_at, th.last_message_at, th.is_sent_only, th.label_id, th.label_source, th.important, th.important_source,
            th.spam_score, th.created_at, th.updated_at
          )
      );
    } else {
      threadStmts.push(
        db
          .prepare(
            `UPDATE threads SET subject = ?, snippet = ?, bucket = ?, unread = ?, has_attachments = ?, participants_json = ?, last_from_email = ?, last_from_name = ?, message_count = ?, first_message_at = ?, last_message_at = ?, is_sent_only = ?, label_id = ?, label_source = ?, important = ?, important_source = ?, spam_score = ?, updated_at = ? WHERE id = ?`
          )
          .bind(
            th.subject, th.snippet, th.bucket, th.unread, th.has_attachments, th.participants_json,
            th.last_from_email, th.last_from_name, th.message_count, th.first_message_at, th.last_message_at, th.is_sent_only,
            th.label_id, th.label_source, th.important, th.important_source, th.spam_score, th.updated_at, th.id
          )
      );
    }
  }

  // Order matters: contacts + threads before messages (FK).
  await runBatch(db, [...contactStmts, ...threadStmts, ...stmts], 40);

  // Web Push: any thread that received incoming mail and ended up unread in the inbox (replies too).
  if (added) {
    try {
      const { notifyNewMail } = await import("./push");
      const rows = [...threadMap.values()].filter((th) => th._incoming && th.unread === 1 && th.bucket === "inbox");
      if (rows.length) await notifyNewMail(env, account.user_id, rows, myEmail.split("@")[1] ?? "");
    } catch (e) {
      await logSync(db, account.id, "warn", `Web push failed: ${(e as Error).message}`);
    }
  }
  return { added, threadIds: [...touchedThreads] };
}
