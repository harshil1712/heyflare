import { Hono } from "hono";
import type { AppEnv, Env } from "../env";
import type { AttachmentRow, MessageRow, ThreadRow } from "../db";
import { now, inClause, senderStatuses, toThreadSummary, toMessage } from "../db";
import { deleteThreadsCascade } from "../blobs";
import type { Counts, SearchResult, SenderStatus, ThreadDetail } from "@shared/types";
import { searchThreads } from "../fts";

const mail = new Hono<AppEnv>();

const PAGE = 50;

/** `t.account_id IN (...)` for the mailboxes in scope. */
function scope(c: any, alias = "t"): { sql: string; params: string[] } {
  const ids: string[] = c.get("accountIds") ?? [];
  const inc = inClause(ids);
  return { sql: `${alias}.account_id IN ${inc.sql}`, params: inc.params };
}

/** Every domain mailbox the user owns (unscoped — ownership checks). */
function owned(c: any): { sql: string; params: string[] } {
  return inClause(c.get("allAccountIds") ?? []);
}

// ---------- Counts ----------
mail.get("/counts", async (c) => {
  const db = c.env.DB;
  const sc = scope(c);
  const rows = await db
    .prepare(
      `SELECT t.account_id, t.bucket, COUNT(*) AS n FROM threads t
       WHERE ${sc.sql} AND t.merged_into IS NULL AND t.unread = 1 AND t.is_sent_only = 0 AND t.bucket IN ('inbox', 'spam')
       GROUP BY t.account_id, t.bucket`
    )
    .bind(...sc.params)
    .all<{ account_id: string; bucket: string; n: number }>();
  const dsc = scope(c, "d");
  const drafts = await db
    .prepare(`SELECT d.status, COUNT(*) AS n FROM drafts d WHERE ${dsc.sql} AND d.status IN ('draft', 'scheduled', 'sending', 'failed') GROUP BY d.status`)
    .bind(...dsc.params)
    .all<{ status: string; n: number }>();
  const counts: Counts = { inbox: 0, spam: 0, drafts: 0, scheduled: 0, by_mailbox: {} };
  for (const r of rows.results) {
    if (r.bucket === "inbox") {
      counts.inbox += r.n;
      counts.by_mailbox[r.account_id] = (counts.by_mailbox[r.account_id] ?? 0) + r.n;
    } else if (r.bucket === "spam") {
      counts.spam += r.n;
    }
  }
  for (const d of drafts.results) {
    if (d.status === "scheduled" || d.status === "sending") counts.scheduled += d.n;
    else counts.drafts += d.n; // 'failed' counts as a draft: it still needs attention
  }
  return c.json(counts);
});

// ---------- Thread lists ----------
function encodeCursor(lastMessageAt: number, id: string): string {
  return btoa(`${lastMessageAt}:${id}`);
}
function decodeCursor(s: string | undefined): { at: number; id: string } | null {
  if (!s) return null;
  try {
    const [at, id] = atob(s).split(":", 2);
    const n = Number(at);
    return Number.isFinite(n) && id ? { at: n, id } : null;
  } catch {
    return null;
  }
}

const FOLDERS = new Set(["inbox", "archive", "spam", "trash", "sent"]);

mail.get("/threads", async (c) => {
  const db = c.env.DB;
  const sc = scope(c);
  if (!(c.get("accountIds") ?? []).length) return c.json({ important: [], threads: [], next_cursor: null });
  const folder = c.req.query("folder") ?? "inbox";
  if (!FOLDERS.has(folder)) return c.json({ error: "invalid_folder" }, 400);
  const label = c.req.query("label") ?? null;
  const unread = c.req.query("unread") === "1";
  const cursor = decodeCursor(c.req.query("cursor"));

  // Label ids are owner-wide, but the id still has to be one of the user's.
  if (label) {
    const ok = await db.prepare(`SELECT id FROM labels WHERE id = ? AND user_id = ?`).bind(label, c.get("user").id).first();
    if (!ok) return c.json({ error: "not_found" }, 404);
  }

  const where: string[] = [sc.sql, `t.merged_into IS NULL`];
  const params: unknown[] = [...sc.params];
  if (folder === "sent") {
    where.push(`t.bucket <> 'trash' AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.is_from_me = 1)`);
  } else {
    where.push(`t.bucket = ?`, `t.is_sent_only = 0`);
    params.push(folder);
    // Unlabeled inbox keeps important threads out of `threads` on every page — they pin separately.
    if (folder === "inbox" && !label) where.push(`t.important = 0`);
  }
  if (label) {
    where.push(`t.label_id = ?`);
    params.push(label);
  }
  if (unread) where.push(`t.unread = 1`);
  if (cursor) {
    where.push(`(t.last_message_at < ? OR (t.last_message_at = ? AND t.id < ?))`);
    params.push(cursor.at, cursor.at, cursor.id);
  }

  const rows = await db
    .prepare(`SELECT t.* FROM threads t WHERE ${where.join(" AND ")} ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?`)
    .bind(...params, PAGE + 1)
    .all<ThreadRow>();
  const hasMore = rows.results.length > PAGE;
  const page = rows.results.slice(0, PAGE);
  const next = hasMore && page.length ? encodeCursor(page[page.length - 1].last_message_at, page[page.length - 1].id) : null;

  // Important threads pin to the top of the first inbox page — but only in the unlabeled inbox view.
  let important: ThreadRow[] = [];
  if (folder === "inbox" && !label && !cursor) {
    const imp = await db
      .prepare(`SELECT t.* FROM threads t WHERE ${sc.sql} AND t.merged_into IS NULL AND t.bucket = 'inbox' AND t.is_sent_only = 0 AND t.important = 1${unread ? " AND t.unread = 1" : ""} ORDER BY t.last_message_at DESC, t.id DESC LIMIT 200`)
      .bind(...sc.params)
      .all<ThreadRow>();
    important = imp.results;
  }

  return c.json({
    important: important.map(toThreadSummary),
    threads: page.map(toThreadSummary),
    next_cursor: next,
  });
});

// ---------- Search ----------
mail.get("/search", async (c) => {
  const db = c.env.DB;
  const ids = c.get("accountIds") ?? [];
  const q = (c.req.query("q") ?? "").trim();
  const page = Math.max(0, parseInt(c.req.query("page") ?? "0", 10) || 0);
  if (!q || !ids.length) return c.json({ threads: [], next: null });
  const { hits, mode } = await searchThreads(db, ids, q, { limit: PAGE + 1, offset: page * PAGE });
  const hasMore = hits.length > PAGE;
  const out: SearchResult = {
    threads: hits.slice(0, PAGE).map((h) => toThreadSummary(h.thread)),
    next: hasMore ? page + 1 : null,
    q,
    mode,
    highlights: hits.slice(0, PAGE).map((h) => ({ thread_id: h.thread.id, snippet: h.highlight ?? null })),
  };
  return c.json(out);
});

// ---------- Thread detail ----------
/** A thread row the user owns through a domain mailbox. */
async function ownedThread(db: D1Database, userId: string, id: string): Promise<ThreadRow | null> {
  return (
    (await db
      .prepare(`SELECT t.* FROM threads t JOIN accounts a ON a.id = t.account_id WHERE t.id = ? AND a.user_id = ? AND a.provider = 'domain'`)
      .bind(id, userId)
      .first<ThreadRow>()) ?? null
  );
}

export async function loadThreadDetail(db: D1Database, userId: string, id: string): Promise<ThreadDetail | null> {
  const row = await ownedThread(db, userId, id);
  if (!row) return null;
  const accId = row.account_id;
  const msgs = await db.prepare(`SELECT * FROM messages WHERE thread_id = ? AND account_id = ? ORDER BY date ASC`).bind(row.id, accId).all<MessageRow>();
  const atts = await db.prepare(`SELECT * FROM attachments WHERE thread_id = ? AND account_id = ? ORDER BY created_at ASC`).bind(row.id, accId).all<AttachmentRow>();
  const attsByMsg = new Map<string, AttachmentRow[]>();
  for (const a of atts.results) {
    const arr = attsByMsg.get(a.message_id) ?? [];
    arr.push(a);
    attsByMsg.set(a.message_id, arr);
  }
  const email = row.last_from_email?.toLowerCase();
  const statuses = email ? await senderStatuses(db, userId, [email]) : new Map();
  const sender = email ? { email, status: statuses.get(email) ?? ("pending" as const) } : null;
  return {
    ...toThreadSummary(row),
    messages: msgs.results.map((m) => toMessage(m, attsByMsg.get(m.id) ?? [])),
    sender,
    spam_score: row.spam_score ?? null,
  };
}

mail.get("/threads/:id", async (c) => {
  const db = c.env.DB;
  const id = c.req.param("id");
  const detail = await loadThreadDetail(db, c.get("user").id, id);
  if (!detail) return c.json({ error: "not_found" }, 404);
  if (c.req.query("peek") !== "1" && detail.unread) {
    await db.batch([
      db.prepare(`UPDATE threads SET unread = 0, updated_at = ? WHERE id = ?`).bind(now(), id),
      db.prepare(`UPDATE messages SET unread = 0 WHERE thread_id = ?`).bind(id),
    ]);
    detail.unread = false;
    for (const m of detail.messages) m.unread = false;
  }
  return c.json(detail);
});

// ---------- Actions ----------
type ActionBody = {
  ids?: string[];
  action?: string;
  folder?: string;
  label_id?: string | null;
  on?: boolean;
};

/** The email the owner's own mailboxes send from — never block these. */
async function ownEmails(db: D1Database, userId: string): Promise<Set<string>> {
  const rows = await db.prepare(`SELECT email FROM accounts WHERE user_id = ? AND provider = 'domain'`).bind(userId).all<{ email: string }>();
  return new Set(rows.results.map((r) => r.email.toLowerCase()));
}

mail.post("/threads/actions", async (c) => {
  const db = c.env.DB;
  const user = c.get("user");
  const body = await c.req.json<ActionBody>().catch(() => ({}) as ActionBody);
  const action = body.action ?? "";
  const ids = [...new Set(body.ids ?? [])].slice(0, 200);
  if (!ids.length || !action) return c.json({ error: "bad_request" }, 400);
  const own = owned(c);
  const ownIds: string[] = c.get("allAccountIds") ?? [];
  if (!ownIds.length) return c.json({ ok: true, count: 0 });
  const idinc = inClause(ids);
  const mine = await db
    .prepare(`SELECT * FROM threads WHERE id IN ${idinc.sql} AND account_id IN ${own.sql} AND merged_into IS NULL`)
    .bind(...idinc.params, ...own.params)
    .all<ThreadRow>();
  const rows = mine.results;
  if (!rows.length) return c.json({ ok: true, count: 0 });
  const mineIds = rows.map((r) => r.id);
  const minc = inClause(mineIds);
  const t = now();

  switch (action) {
    case "move": {
      const folder = body.folder;
      if (!folder || !["inbox", "archive", "trash"].includes(folder)) return c.json({ error: "invalid_folder" }, 400);
      await db.prepare(`UPDATE threads SET bucket = ?, updated_at = ? WHERE id IN ${minc.sql}`).bind(folder, t, ...minc.params).run();
      return c.json({ ok: true, count: mineIds.length });
    }
    case "delete": {
      // Permanent delete only out of Trash or Spam — anything else is a move.
      const doomed = rows.filter((r) => r.bucket === "trash" || r.bucket === "spam").map((r) => r.id);
      await deleteThreadsCascade(c.env, doomed);
      return c.json({ ok: true, count: doomed.length });
    }
    case "read":
    case "unread": {
      const un = action === "unread" ? 1 : 0;
      await db.batch([
        db.prepare(`UPDATE threads SET unread = ?, updated_at = ? WHERE id IN ${minc.sql}`).bind(un, t, ...minc.params),
        ...(un ? [] : [db.prepare(`UPDATE messages SET unread = 0 WHERE thread_id IN ${minc.sql}`).bind(...minc.params)]),
      ]);
      return c.json({ ok: true, count: mineIds.length });
    }
    case "spam":
    case "not_spam": {
      const blocked = action === "spam";
      const ownAddrs = await ownEmails(db, user.id);
      // Latest incoming sender per thread, one query.
      const senderRows = await db
        .prepare(
          `SELECT m.thread_id, m.account_id, LOWER(m.from_email) AS email, m.from_name FROM messages m
           JOIN (SELECT thread_id, MAX(date) AS md FROM messages WHERE thread_id IN ${minc.sql} AND is_from_me = 0 GROUP BY thread_id) latest
             ON latest.thread_id = m.thread_id AND latest.md = m.date
           WHERE m.thread_id IN ${minc.sql} AND m.is_from_me = 0`
        )
        .bind(...minc.params, ...minc.params)
        .all<{ thread_id: string; account_id: string; email: string; from_name: string }>();
      // Own addresses move the thread but never get a sender decision. Others dedupe by email.
      const decidables = new Map<string, { email: string; name: string; accountIds: Set<string> }>();
      for (const r of senderRows.results) {
        if (!r.email || ownAddrs.has(r.email)) continue;
        const d = decidables.get(r.email) ?? { email: r.email, name: r.from_name ?? "", accountIds: new Set() };
        d.accountIds.add(r.account_id);
        decidables.set(r.email, d);
      }
      const senders = [...decidables.keys()];
      if (senders.length) {
        const status = blocked ? "blocked" : "allowed";
        const emailsInc = inClause(senders);
        // Update every existing owner-wide row, then upsert one row per (mailbox, sender) of the named threads.
        await db
          .prepare(`UPDATE contacts SET screen_status = ?, screened_at = ? WHERE email IN ${emailsInc.sql} AND account_id IN ${own.sql}`)
          .bind(status, t, ...emailsInc.params, ...own.params)
          .run();
        const inserts: D1PreparedStatement[] = [];
        for (const d of decidables.values()) {
          for (const aid of d.accountIds) {
            inserts.push(
              db
                .prepare(
                  `INSERT INTO contacts (id, account_id, email, name, screen_status, screened_at, first_seen_at, last_seen_at, message_count)
                   SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0
                   WHERE NOT EXISTS (SELECT 1 FROM contacts WHERE account_id = ? AND email = ?)`
                )
                .bind(crypto.randomUUID(), aid, d.email, d.name, status, t, t, t, aid, d.email)
            );
          }
        }
        if (inserts.length) await db.batch(inserts);
        // Fan out: everything from these senders follows the decision.
        await db
          .prepare(
            blocked
              ? `UPDATE threads SET bucket = 'spam', updated_at = ? WHERE account_id IN ${own.sql} AND bucket IN ('inbox', 'archive') AND LOWER(last_from_email) IN ${emailsInc.sql}`
              : `UPDATE threads SET bucket = 'inbox', updated_at = ? WHERE account_id IN ${own.sql} AND bucket = 'spam' AND LOWER(last_from_email) IN ${emailsInc.sql}`
          )
          .bind(t, ...own.params, ...emailsInc.params)
          .run();
      }
      // The threads the action names always move, even when the sender couldn't be decided (or is an own address).
      await db.prepare(`UPDATE threads SET bucket = ?, updated_at = ? WHERE id IN ${minc.sql}`).bind(blocked ? "spam" : "inbox", t, ...minc.params).run();
      return c.json({ ok: true, count: mineIds.length });
    }
    case "label": {
      const labelId = body.label_id ?? null;
      if (labelId) {
        const ok = await db.prepare(`SELECT id FROM labels WHERE id = ? AND user_id = ?`).bind(labelId, user.id).first();
        if (!ok) return c.json({ error: "label_not_found" }, 404);
      }
      await db.prepare(`UPDATE threads SET label_id = ?, label_source = 'user', updated_at = ? WHERE id IN ${minc.sql}`).bind(labelId, t, ...minc.params).run();
      return c.json({ ok: true, count: mineIds.length });
    }
    case "important": {
      const on = body.on !== false;
      await db.prepare(`UPDATE threads SET important = ?, important_source = 'user', updated_at = ? WHERE id IN ${minc.sql}`).bind(on ? 1 : 0, t, ...minc.params).run();
      return c.json({ ok: true, count: mineIds.length });
    }
    default:
      return c.json({ error: "unknown_action" }, 400);
  }
});

// ---------- Attachment proxy ----------
mail.get("/messages/:id/attachments/:attId", async (c) => {
  const db = c.env.DB;
  const att = await db
    .prepare(
      `SELECT a.* FROM attachments a JOIN accounts ac ON ac.id = a.account_id
       WHERE a.id = ? AND a.message_id = ? AND ac.user_id = ? AND ac.provider = 'domain'`
    )
    .bind(c.req.param("attId"), c.req.param("id"), c.get("user").id)
    .first<AttachmentRow>();
  if (!att) return c.json({ error: "not_found" }, 404);
  const download = c.req.query("download") === "1";
  const safeName = (att.filename || "attachment").replace(/[\r\n"]/g, "_");
  let ctype = att.mime_type || "application/octet-stream";
  if (/^text\/html/i.test(ctype) || /^image\/svg/i.test(ctype)) ctype = "application/octet-stream";
  const { loadAttachmentBytes } = await import("../blobs");
  const bytes = await loadAttachmentBytes(c.env, att);
  if (!bytes) return c.json({ error: "attachment_not_stored" }, 404);
  return new Response(bytes, {
    headers: {
      "content-type": ctype,
      "content-length": String(bytes.byteLength),
      "content-disposition": `${download ? "attachment" : "inline"}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(att.filename || "attachment")}`,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
});

export default mail;
