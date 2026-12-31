import { Hono, type Context } from "hono";
import { scheduleTimer } from "../timers";
import type { AppEnv } from "../env";
import { uid, now, safeJson, inClause, ownedRow, ownedAccount, accountForThread } from "../db";
import type { DraftAttachmentRow, DraftRow } from "../db";
import { sendScheduledDraft } from "../send";
import { attachmentKey, deleteDraft, deleteR2Keys, draftKey, getBytes, DRAFT_ATTACHMENTS_MAX } from "../blobs";
import type { Address, Draft } from "@shared/types";

const compose = new Hono<AppEnv>();

async function mapDraft(db: D1Database, r: DraftRow): Promise<Draft> {
  const atts = await db.prepare(`SELECT id, filename, mime_type, size FROM draft_attachments WHERE draft_id = ? ORDER BY created_at ASC`).bind(r.id).all<DraftAttachmentRow>();
  return {
    id: r.id,
    mailbox_id: r.account_id,
    thread_id: r.thread_id,
    reply_to_message_id: r.reply_to_message_id,
    to: safeJson<Address[]>(r.to_json, []),
    cc: safeJson<Address[]>(r.cc_json, []),
    bcc: safeJson<Address[]>(r.bcc_json, []),
    subject: r.subject,
    body_html: r.body_html,
    send_at: r.send_at,
    status: r.status,
    error: r.error,
    attachments: atts.results.map((a) => ({ id: a.id, filename: a.filename, mime_type: a.mime_type, size: a.size })),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function cleanAddrs(list: unknown): Address[] {
  if (!Array.isArray(list)) return [];
  const out: Address[] = [];
  for (const x of list) {
    if (typeof x === "string") {
      const e = x.trim().toLowerCase();
      if (EMAIL_RE.test(e)) out.push({ email: e, name: "" });
    } else if (x && typeof x === "object" && typeof (x as any).email === "string") {
      const e = (x as any).email.trim().toLowerCase();
      if (EMAIL_RE.test(e)) out.push({ email: e, name: String((x as any).name ?? "").slice(0, 200) });
    }
  }
  return out;
}

const BODY_MAX = 1_000_000;

/** Shared POST/PATCH draft body: mailbox + recipients + subject + body (all-or-nothing fields). */
interface DraftBody {
  raw: { thread_id?: string; reply_to_message_id?: string; copy_attachments_from?: string };
  mailbox_id: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  body_html: string;
}

async function parseDraftBody(c: Context<AppEnv>): Promise<DraftBody | Response> {
  const b = await c.req.json<any>().catch(() => ({}));
  if (typeof b.mailbox_id !== "string" || !b.mailbox_id) return c.json({ error: "invalid_mailbox" }, 400);
  const acc = await ownedAccount(c.env.DB, c.get("user").id, b.mailbox_id);
  if (!acc) return c.json({ error: "invalid_mailbox" }, 400);
  const bodyHtml = String(b.body_html ?? "");
  if (bodyHtml.length > BODY_MAX) return c.json({ error: "body_too_large" }, 413);
  return {
    raw: b,
    mailbox_id: acc.id,
    to: cleanAddrs(b.to),
    cc: cleanAddrs(b.cc),
    bcc: cleanAddrs(b.bcc),
    subject: String(b.subject ?? "").slice(0, 500),
    body_html: bodyHtml,
  };
}

compose.get("/drafts", async (c) => {
  const db = c.env.DB;
  const sc = inClause(c.get("accountIds"));
  const rows = await db
    .prepare(`SELECT * FROM drafts WHERE account_id IN ${sc.sql} AND status IN ('draft','scheduled','sending','failed') ORDER BY updated_at DESC LIMIT 200`)
    .bind(...sc.params)
    .all<DraftRow>();
  const out: Draft[] = [];
  for (const r of rows.results) out.push(await mapDraft(db, r));
  return c.json(out);
});

compose.get("/drafts/:id", async (c) => {
  const row = await ownedRow<DraftRow>(c.env.DB, "drafts", c.req.param("id"), c.get("user").id);
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json(await mapDraft(c.env.DB, row));
});

compose.post("/drafts", async (c) => {
  const db = c.env.DB;
  const parsed = await parseDraftBody(c);
  if (parsed instanceof Response) return parsed;
  const b = parsed.raw;

  // Forward: the source must be owned and fit the cap before a draft exists at all.
  let srcAtts: { id: string; account_id: string; filename: string; mime_type: string; size: number }[] = [];
  if (typeof b.copy_attachments_from === "string" && b.copy_attachments_from) {
    const src = await ownedRow<{ id: string }>(db, "messages", b.copy_attachments_from, c.get("user").id);
    if (!src) return c.json({ error: "message_not_found" }, 404);
    srcAtts = (await db.prepare(`SELECT id, account_id, filename, mime_type, size FROM attachments WHERE message_id = ? AND is_inline = 0`).bind(src.id).all<{ id: string; account_id: string; filename: string; mime_type: string; size: number }>()).results;
    const total = srcAtts.reduce((n, a) => n + (a.size ?? 0), 0);
    if (total > DRAFT_ATTACHMENTS_MAX) return c.json({ error: "attachments_too_large" }, 413);
  }
  const id = uid();
  const t = now();
  // thread_id / reply_to_message_id are set on create only — a PATCH never rethreads a draft.
  await db
    .prepare(
      `INSERT INTO drafts (id, account_id, thread_id, reply_to_message_id, to_json, cc_json, bcc_json, subject, body_html, send_at, status, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'draft', NULL, ?, ?)`
    )
    .bind(id, parsed.mailbox_id, b.thread_id ?? null, b.reply_to_message_id ?? null, JSON.stringify(parsed.to), JSON.stringify(parsed.cc), JSON.stringify(parsed.bcc), parsed.subject, parsed.body_html, t, t)
    .run();
  if (srcAtts.length) {
    let used = 0;
    for (const a of srcAtts) {
      const bytes = await getBytes(c.env, attachmentKey(a.account_id, a.id));
      if (!bytes) continue;
      used += bytes.byteLength;
      if (used > DRAFT_ATTACHMENTS_MAX) break;
      const attId = uid();
      await c.env.ATTACHMENTS.put(draftKey(id, attId), bytes);
      await db
        .prepare(`INSERT INTO draft_attachments (id, draft_id, filename, mime_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(attId, id, a.filename, a.mime_type, bytes.byteLength, t)
        .run();
    }
  }
  const row = await db.prepare(`SELECT * FROM drafts WHERE id = ?`).bind(id).first<DraftRow>();
  return c.json(await mapDraft(db, row!));
});

// Full overwrite of mailbox/to/cc/bcc/subject/body — the client always sends all of them.
compose.patch("/drafts/:id", async (c) => {
  const db = c.env.DB;
  const row = await ownedRow<DraftRow>(db, "drafts", c.req.param("id"), c.get("user").id);
  if (!row) return c.json({ error: "not_found" }, 404);
  const parsed = await parseDraftBody(c);
  if (parsed instanceof Response) return parsed;
  // The status guard lives in the UPDATE: a claimed draft belongs to the sender, and a
  // PATCH racing a schedule can no longer slip through the earlier read.
  const upd = await db
    .prepare(`UPDATE drafts SET account_id = ?, to_json = ?, cc_json = ?, bcc_json = ?, subject = ?, body_html = ?, status = CASE WHEN status = 'failed' THEN 'draft' ELSE status END, error = CASE WHEN status = 'failed' THEN NULL ELSE error END, send_at = CASE WHEN status = 'failed' THEN NULL ELSE send_at END, updated_at = ? WHERE id = ? AND status NOT IN ('scheduled', 'sending')`)
    .bind(parsed.mailbox_id, JSON.stringify(parsed.to), JSON.stringify(parsed.cc), JSON.stringify(parsed.bcc), parsed.subject, parsed.body_html, now(), row.id)
    .run();
  if (!upd.meta.changes) return c.json({ error: "draft_scheduled" }, 409);
  const fresh = await db.prepare(`SELECT * FROM drafts WHERE id = ?`).bind(row.id).first<DraftRow>();
  return c.json(await mapDraft(db, fresh!));
});

compose.delete("/drafts/:id", async (c) => {
  const row = await ownedRow<DraftRow>(c.env.DB, "drafts", c.req.param("id"), c.get("user").id);
  if (!row) return c.json({ error: "not_found" }, 404);
  // Take it back from its timer first, so a send can't start while it is being deleted.
  const claimed = await c.env.DB.prepare(`UPDATE drafts SET status = 'draft', send_at = NULL WHERE id = ? AND status <> 'sending'`).bind(row.id).run();
  if (!claimed.meta.changes) return c.json({ error: "draft_scheduled" }, 409);
  await deleteDraft(c.env, row.id);
  return c.json({ ok: true });
});

// ---------- Draft attachments ----------
async function ownedDraft(c: Context<AppEnv>): Promise<DraftRow | null> {
  return ownedRow<DraftRow>(c.env.DB, "drafts", c.req.param("id") ?? "", c.get("user").id);
}

compose.post("/drafts/:id/attachments", async (c) => {
  const db = c.env.DB;
  const draft = await ownedDraft(c);
  if (!draft) return c.json({ error: "not_found" }, 404);
  if (draft.status === "scheduled" || draft.status === "sending") return c.json({ error: "draft_scheduled" }, 409);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return c.json({ error: "file_required" }, 400);
  const used = (await db.prepare(`SELECT COALESCE(SUM(size), 0) AS n FROM draft_attachments WHERE draft_id = ?`).bind(draft.id).first<{ n: number }>())?.n ?? 0;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (used + bytes.byteLength > DRAFT_ATTACHMENTS_MAX) return c.json({ error: "attachments_too_large" }, 413);
  const attId = uid();
  await c.env.ATTACHMENTS.put(draftKey(draft.id, attId), bytes);
  await db
    .prepare(`INSERT INTO draft_attachments (id, draft_id, filename, mime_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(attId, draft.id, (file.name || "attachment").slice(0, 500), file.type || "application/octet-stream", bytes.byteLength, now())
    .run();
  return c.json({ id: attId, filename: file.name || "attachment", mime_type: file.type || "application/octet-stream", size: bytes.byteLength });
});

compose.delete("/drafts/:id/attachments/:attId", async (c) => {
  const draft = await ownedDraft(c);
  if (!draft) return c.json({ error: "not_found" }, 404);
  if (draft.status === "scheduled" || draft.status === "sending") return c.json({ error: "draft_scheduled" }, 409);
  const att = await c.env.DB.prepare(`SELECT * FROM draft_attachments WHERE id = ? AND draft_id = ?`).bind(c.req.param("attId"), draft.id).first<DraftAttachmentRow>();
  if (!att) return c.json({ error: "not_found" }, 404);
  await c.env.DB.prepare(`DELETE FROM draft_attachments WHERE id = ?`).bind(att.id).run();
  await deleteR2Keys(c.env, [draftKey(draft.id, att.id)]);
  return c.json({ ok: true });
});

// ---------- Send ----------
// Every send goes through a saved draft; sendScheduledDraft is the one path that claims, sends
// and cleans it up. undo_seconds schedules the send a few seconds out so it can be cancelled.
const SCHEDULE_MAX_MS = 365 * 24 * 60 * 60 * 1000;

compose.post("/send", async (c) => {
  const db = c.env.DB;
  const b = await c.req.json<any>().catch(() => ({}));
  if (typeof b.draft_id !== "string" || !b.draft_id) return c.json({ error: "draft_not_found" }, 404);
  const draft = await ownedRow<DraftRow>(db, "drafts", b.draft_id, c.get("user").id);
  if (!draft) return c.json({ error: "draft_not_found" }, 404);

  const recipients = safeJson<Address[]>(draft.to_json, []).length + safeJson<Address[]>(draft.cc_json, []).length + safeJson<Address[]>(draft.bcc_json, []).length;
  if (!recipients) return c.json({ error: "no_recipients" }, 400);
  if (recipients > 50) return c.json({ error: "too_many_recipients" }, 400);
  // A reply must go out from the mailbox that owns the thread.
  if (draft.thread_id) {
    const owner = await accountForThread(db, c.get("user").id, draft.thread_id);
    if (!owner || owner.id !== draft.account_id) return c.json({ error: "reply_from_other_mailbox" }, 400);
  }
  const sendAt = b.send_at ? Number(b.send_at) : null;
  if (sendAt !== null && (!Number.isFinite(sendAt) || sendAt <= now())) return c.json({ error: "send_at_in_past" }, 400);
  if (sendAt !== null && sendAt > now() + SCHEDULE_MAX_MS) return c.json({ error: "send_at_too_far" }, 400);
  const undoSeconds = b.undo_seconds !== undefined && b.undo_seconds !== null ? Number(b.undo_seconds) : 0;
  if (undoSeconds && (undoSeconds < 1 || undoSeconds > 60)) return c.json({ error: "invalid_undo_seconds" }, 400);

  const at = undoSeconds ? now() + undoSeconds * 1000 : sendAt ?? now();

  // Claim for scheduling: a claimed draft (sending/sent) is a 409.
  const upd = await db
    .prepare(`UPDATE drafts SET status = 'scheduled', send_at = ?, error = NULL, updated_at = ? WHERE id = ? AND status IN ('draft', 'failed', 'scheduled')`)
    .bind(at, now(), draft.id)
    .run();
  if (!upd.meta.changes) return c.json({ error: "draft_in_flight" }, 409);

  if (at > now()) {
    try {
      await scheduleTimer(c.env, { draftId: draft.id, at });
    } catch (e) {
      // No timer, no send — hand the draft back instead of leaving it stuck.
      await db.prepare(`UPDATE drafts SET status = 'draft', send_at = NULL, error = ?, updated_at = ? WHERE id = ?`).bind(((e as Error).message ?? "schedule failed").slice(0, 500), now(), draft.id).run();
      return c.json({ error: "schedule_failed" }, 502);
    }
    return c.json({ ok: true, scheduled: true, send_at: at });
  }

  const r = await sendScheduledDraft(c.env, draft.id, at);
  if (r.status === "sent") return c.json({ ok: true, scheduled: false });
  return c.json({ error: "send_failed", message: (r.error ?? "send failed").slice(0, 500) }, 502);
});

compose.post("/send/cancel", async (c) => {
  const b = await c.req.json<{ draft_id?: string }>().catch(() => ({}) as any);
  const own = inClause(c.get("allAccountIds"));
  const r = await c.env.DB.prepare(`UPDATE drafts SET status = 'draft', send_at = NULL, updated_at = ? WHERE id = ? AND account_id IN ${own.sql} AND status = 'scheduled'`)
    .bind(now(), b.draft_id ?? "", ...own.params)
    .run();
  if (!r.meta.changes) return c.json({ error: "not_scheduled" }, 404);
  return c.json({ ok: true });
});

export default compose;
