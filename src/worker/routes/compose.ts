import { Hono, type Context } from "hono";
import { scheduleTimer } from "../timers";
import type { AppEnv } from "../env";
import { uid, now, safeJson, inClause, ownedRow, ownedAccount, accountForThread } from "../db";
import type { AccountRow, DraftAttachmentRow, DraftRow } from "../db";
import { draftAttachments, sendMail } from "../send";
import { deleteDraftAttachments, draftAttachmentR2Keys, deleteR2Keys, loadDraftAttachmentBytes, putDraftAttachment, DRAFT_ATTACHMENTS_MAX } from "../blobs";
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

/** Mailbox a new draft is written under: body.mailbox_id (must be owned) → the thread's mailbox → primary. */
async function draftMailboxId(c: Context<AppEnv>, b: any): Promise<string | null> {
  const db = c.env.DB;
  const user = c.get("user");
  if (typeof b.mailbox_id === "string" && b.mailbox_id) {
    const a = await ownedAccount(db, user.id, b.mailbox_id);
    return a ? a.id : null;
  }
  if (typeof b.thread_id === "string" && b.thread_id) {
    const a = await accountForThread(db, user.id, b.thread_id);
    return a ? a.id : null;
  }
  return c.get("account")?.id ?? null;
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

const BODY_MAX = 1_000_000;

compose.get("/drafts/:id", async (c) => {
  const row = await ownedRow<DraftRow>(c.env.DB, "drafts", c.req.param("id"), c.get("user").id);
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json(await mapDraft(c.env.DB, row));
});

compose.post("/drafts", async (c) => {
  const db = c.env.DB;
  const b = await c.req.json<any>().catch(() => ({}));
  const accountId = await draftMailboxId(c, b);
  if (!accountId) return c.json({ error: "invalid_mailbox" }, 400);
  const bodyHtml = String(b.body_html ?? "");
  if (bodyHtml.length > BODY_MAX) return c.json({ error: "body_too_large" }, 413);
  // Forward: the source must be owned and fit the cap before a draft exists at all.
  let srcAtts: (DraftAttachmentRow & { account_id: string; r2_key?: string | null })[] = [];
  if (typeof b.copy_attachments_from === "string" && b.copy_attachments_from) {
    const src = await ownedRow<{ id: string }>(db, "messages", b.copy_attachments_from, c.get("user").id);
    if (!src) return c.json({ error: "message_not_found" }, 404);
    srcAtts = (await db.prepare(`SELECT * FROM attachments WHERE message_id = ? AND is_inline = 0`).bind(src.id).all<any>()).results;
    const total = srcAtts.reduce((n, a) => n + (a.size ?? 0), 0);
    if (total > DRAFT_ATTACHMENTS_MAX) return c.json({ error: "attachments_too_large" }, 413);
  }
  const id = uid();
  const t = now();
  await db
    .prepare(
      `INSERT INTO drafts (id, account_id, thread_id, reply_to_message_id, to_json, cc_json, bcc_json, subject, body_html, send_at, status, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'draft', NULL, ?, ?)`
    )
    .bind(id, accountId, b.thread_id ?? null, b.reply_to_message_id ?? null, JSON.stringify(cleanAddrs(b.to)), JSON.stringify(cleanAddrs(b.cc)), JSON.stringify(cleanAddrs(b.bcc)), String(b.subject ?? "").slice(0, 500), bodyHtml, t, t)
    .run();
  if (srcAtts.length) {
    const { loadAttachmentBytes } = await import("../blobs");
    let used = 0;
    for (const a of srcAtts) {
      const bytes = await loadAttachmentBytes(c.env, a as any);
      if (!bytes) continue;
      used += bytes.byteLength;
      if (used > DRAFT_ATTACHMENTS_MAX) break;
      const attId = uid();
      const put = await putDraftAttachment(c.env, id, attId, bytes);
      await db
        .prepare(`INSERT INTO draft_attachments (id, draft_id, filename, mime_type, size, r2_key, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(attId, id, a.filename, a.mime_type, bytes.byteLength, put.r2_key, put.data, t)
        .run();
    }
  }
  const row = await db.prepare(`SELECT * FROM drafts WHERE id = ?`).bind(id).first<DraftRow>();
  return c.json(await mapDraft(db, row!));
});

compose.patch("/drafts/:id", async (c) => {
  const db = c.env.DB;
  const row = await ownedRow<DraftRow>(db, "drafts", c.req.param("id"), c.get("user").id);
  if (!row) return c.json({ error: "not_found" }, 404);
  const b = await c.req.json<any>().catch(() => ({}));
  const bodyHtml = b.body_html !== undefined ? String(b.body_html) : row.body_html;
  if (bodyHtml.length > BODY_MAX) return c.json({ error: "body_too_large" }, 413);
  let accountId: string = row.account_id;
  if (typeof b.mailbox_id === "string" && b.mailbox_id && b.mailbox_id !== row.account_id) {
    const a = await ownedAccount(db, c.get("user").id, b.mailbox_id);
    if (!a) return c.json({ error: "invalid_mailbox" }, 400);
    accountId = a.id;
  }
  // The status guard lives in the UPDATE: a claimed draft belongs to the sender, and a
  // PATCH racing a schedule can no longer slip through the earlier read.
  const upd = await db
    .prepare(`UPDATE drafts SET account_id = ?, thread_id = ?, reply_to_message_id = ?, to_json = ?, cc_json = ?, bcc_json = ?, subject = ?, body_html = ?, status = CASE WHEN status = 'failed' THEN 'draft' ELSE status END, error = CASE WHEN status = 'failed' THEN NULL ELSE error END, updated_at = ? WHERE id = ? AND status NOT IN ('scheduled', 'sending')`)
    .bind(
      accountId,
      b.thread_id !== undefined ? b.thread_id : row.thread_id,
      b.reply_to_message_id !== undefined ? b.reply_to_message_id : row.reply_to_message_id,
      b.to !== undefined ? JSON.stringify(cleanAddrs(b.to)) : row.to_json,
      b.cc !== undefined ? JSON.stringify(cleanAddrs(b.cc)) : row.cc_json,
      b.bcc !== undefined ? JSON.stringify(cleanAddrs(b.bcc)) : row.bcc_json,
      b.subject !== undefined ? String(b.subject).slice(0, 500) : row.subject,
      b.body_html !== undefined ? bodyHtml : row.body_html,
      now(),
      row.id
    )
    .run();
  if (!upd.meta.changes) return c.json({ error: "draft_scheduled" }, 409);
  const fresh = await db.prepare(`SELECT * FROM drafts WHERE id = ?`).bind(row.id).first<DraftRow>();
  return c.json(await mapDraft(db, fresh!));
});

compose.delete("/drafts/:id", async (c) => {
  const row = await ownedRow<DraftRow>(c.env.DB, "drafts", c.req.param("id"), c.get("user").id);
  if (!row) return c.json({ error: "not_found" }, 404);
  await deleteDraftAttachments(c.env, row.id);
  await c.env.DB.prepare(`DELETE FROM drafts WHERE id = ?`).bind(row.id).run();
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
  const put = await putDraftAttachment(c.env, draft.id, attId, bytes);
  await db
    .prepare(`INSERT INTO draft_attachments (id, draft_id, filename, mime_type, size, r2_key, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(attId, draft.id, (file.name || "attachment").slice(0, 500), file.type || "application/octet-stream", bytes.byteLength, put.r2_key, put.data, now())
    .run();
  return c.json({ id: attId, filename: file.name || "attachment", mime_type: file.type || "application/octet-stream", size: bytes.byteLength });
});

async function loadOwnedDraftAttachment(c: Context<AppEnv>): Promise<{ draft: DraftRow; att: DraftAttachmentRow } | null> {
  const draft = await ownedDraft(c);
  if (!draft) return null;
  const att = await c.env.DB.prepare(`SELECT * FROM draft_attachments WHERE id = ? AND draft_id = ?`).bind(c.req.param("attId"), draft.id).first<DraftAttachmentRow>();
  return att ? { draft, att } : null;
}

compose.get("/drafts/:id/attachments/:attId", async (c) => {
  const found = await loadOwnedDraftAttachment(c);
  if (!found) return c.json({ error: "not_found" }, 404);
  const bytes = await loadDraftAttachmentBytes(c.env, found.att);
  if (!bytes) return c.json({ error: "attachment_not_stored" }, 404);
  const safeName = (found.att.filename || "attachment").replace(/[\r\n"]/g, "_");
  let ctype = found.att.mime_type || "application/octet-stream";
  if (/^text\/html/i.test(ctype) || /^image\/svg/i.test(ctype)) ctype = "application/octet-stream";
  return new Response(bytes, {
    headers: {
      "content-type": ctype,
      "content-length": String(bytes.byteLength),
      "content-disposition": `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(found.att.filename || "attachment")}`,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
});

compose.delete("/drafts/:id/attachments/:attId", async (c) => {
  const found = await loadOwnedDraftAttachment(c);
  if (!found) return c.json({ error: "not_found" }, 404);
  if (found.draft.status === "scheduled" || found.draft.status === "sending") return c.json({ error: "draft_scheduled" }, 409);
  if (found.att.r2_key && c.env.ATTACHMENTS) await c.env.ATTACHMENTS.delete(found.att.r2_key).catch(() => {});
  await c.env.DB.prepare(`DELETE FROM draft_attachments WHERE id = ?`).bind(found.att.id).run();
  return c.json({ ok: true });
});

// ---------- Send ----------
const SCHEDULE_MAX_MS = 365 * 24 * 60 * 60 * 1000;

compose.post("/send", async (c) => {
  const db = c.env.DB;
  const user = c.get("user");
  const b = await c.req.json<any>().catch(() => ({}));

  // A referenced draft must be one of ours; anything omitted in the body falls back to it.
  let draft: DraftRow | null = null;
  if (typeof b.draft_id === "string" && b.draft_id) {
    draft = await ownedRow<DraftRow>(db, "drafts", b.draft_id, user.id);
    if (!draft) return c.json({ error: "draft_not_found" }, 404);
  }

  const threadId = b.thread_id !== undefined ? b.thread_id : draft?.thread_id ?? null;
  const replyToId = b.reply_to_message_id !== undefined ? b.reply_to_message_id : draft?.reply_to_message_id ?? null;
  const mailboxId = b.mailbox_id !== undefined ? b.mailbox_id : draft?.account_id ?? undefined;

  // From mailbox: explicit/draft mailbox (owned) → the thread's mailbox for replies → primary.
  let acc: AccountRow | null = null;
  if (typeof mailboxId === "string" && mailboxId) {
    acc = await ownedAccount(db, user.id, mailboxId);
    if (!acc) return c.json({ error: "invalid_mailbox" }, 400);
  } else if (typeof threadId === "string" && threadId) {
    acc = await accountForThread(db, user.id, threadId);
    if (!acc) return c.json({ error: "thread_not_found" }, 404);
  } else {
    acc = c.get("account");
  }
  if (!acc) return c.json({ error: "no_mailbox" }, 400);
  // A reply must go out from the mailbox that owns the thread.
  if (typeof threadId === "string" && threadId) {
    const owner = await accountForThread(db, user.id, threadId);
    if (!owner) return c.json({ error: "thread_not_found" }, 404);
    if (owner.id !== acc.id) return c.json({ error: "reply_from_other_mailbox" }, 400);
  }

  const to = b.to !== undefined ? cleanAddrs(b.to) : safeJson<Address[]>(draft?.to_json ?? "[]", []);
  const cc = b.cc !== undefined ? cleanAddrs(b.cc) : safeJson<Address[]>(draft?.cc_json ?? "[]", []);
  const bcc = b.bcc !== undefined ? cleanAddrs(b.bcc) : safeJson<Address[]>(draft?.bcc_json ?? "[]", []);
  if (!to.length && !cc.length && !bcc.length) return c.json({ error: "no_recipients" }, 400);
  if (to.length + cc.length + bcc.length > 50) return c.json({ error: "too_many_recipients" }, 400);
  const subject = (b.subject !== undefined ? String(b.subject) : draft?.subject ?? "").slice(0, 500);
  const body_html = b.body_html !== undefined ? String(b.body_html) : draft?.body_html ?? "";
  if (body_html.length > BODY_MAX) return c.json({ error: "body_too_large" }, 413);
  const sendAt = b.send_at ? Number(b.send_at) : null;
  if (sendAt !== null && (!Number.isFinite(sendAt) || sendAt <= now())) return c.json({ error: "send_at_in_past" }, 400);
  if (sendAt !== null && sendAt > now() + SCHEDULE_MAX_MS) return c.json({ error: "send_at_too_far" }, 400);
  // undo_seconds = server-side undo: the send schedules a few seconds out and can be cancelled.
  const undoSeconds = b.undo_seconds !== undefined && b.undo_seconds !== null ? Number(b.undo_seconds) : 0;
  if (undoSeconds && (undoSeconds < 1 || undoSeconds > 60 || !draft)) return c.json({ error: "invalid_undo_seconds" }, 400);
  const undoAt = undoSeconds && c.env.TIMERS ? now() + undoSeconds * 1000 : 0;
  const scheduleAt = sendAt && sendAt > now() + 30_000 ? sendAt : undoAt || null;

  let attachments: Awaited<ReturnType<typeof draftAttachments>> = [];
  try {
    attachments = draft ? await draftAttachments(c.env, draft.id) : [];
  } catch (e) {
    if ((e as Error).message === "attachment_missing") return c.json({ error: "attachment_missing", message: "A file on this draft is missing. Re-attach it and try again." }, 409);
    throw e;
  }

  if (scheduleAt) {
    const t = now();
    let id: string;
    if (draft) {
      // Rescheduling an existing draft: never touch one the sender has claimed.
      const upd = await db
        .prepare(
          `UPDATE drafts SET account_id = ?, thread_id = ?, reply_to_message_id = ?, to_json = ?, cc_json = ?, bcc_json = ?, subject = ?, body_html = ?, send_at = ?, status = 'scheduled', error = NULL, updated_at = ?
           WHERE id = ? AND status IN ('draft', 'failed', 'scheduled')`
        )
        .bind(acc.id, threadId, replyToId, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), subject, body_html, scheduleAt, t, draft.id)
        .run();
      if (!upd.meta.changes) return c.json({ error: "draft_in_flight" }, 409);
      id = draft.id;
    } else {
      id = uid();
      await db
        .prepare(
          `INSERT INTO drafts (id, account_id, thread_id, reply_to_message_id, to_json, cc_json, bcc_json, subject, body_html, send_at, status, error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', NULL, ?, ?)`
        )
        .bind(id, acc.id, threadId, replyToId, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), subject, body_html, scheduleAt, t, t)
        .run();
    }
    try {
      await scheduleTimer(c.env, { kind: "send", draftId: id, at: scheduleAt });
    } catch (e) {
      // No timer, no send — hand the draft back instead of leaving it stuck.
      await db.prepare(`UPDATE drafts SET status = 'draft', send_at = NULL, error = ?, updated_at = ? WHERE id = ?`).bind(((e as Error).message ?? "schedule failed").slice(0, 500), now(), id).run();
      return c.json({ error: "schedule_failed" }, 502);
    }
    return c.json({ ok: true, scheduled: true, undoable: !!undoAt, draft_id: id, send_at: scheduleAt, mailbox_id: acc.id });
  }

  // Claim the draft before sending so a double-click or a beacon+request pair can't send twice.
  if (draft) {
    const claimed = await db.prepare(`UPDATE drafts SET status = 'sending', updated_at = ? WHERE id = ? AND status IN ('draft', 'failed', 'scheduled')`).bind(now(), draft.id).run();
    if (!claimed.meta.changes) return c.json({ error: "draft_in_flight" }, 409);
  }

  let sent: { thread_id: string; message_id: string };
  try {
    sent = await sendMail(c.env, acc, { thread_id: threadId, reply_to_message_id: replyToId, to, cc, bcc, subject, body_html, attachments });
  } catch (e) {
    if (draft) await db.prepare(`UPDATE drafts SET status = 'draft', error = ?, updated_at = ? WHERE id = ?`).bind(((e as Error).message ?? "").slice(0, 500), now(), draft.id).run();
    const msg = (e as Error).message ?? "";
    if (msg === "sending_not_configured") return c.json({ error: "sending_not_configured", message: "No outbound provider for this mailbox. Enable Cloudflare Email Sending or set RESEND_API_KEY." }, 400);
    return c.json({ error: "send_failed", message: msg.slice(0, 500) }, 502);
  }
  // The provider accepted: the draft goes first so cleanup errors can never mark it failed
  // and get the message sent again. Read the r2_keys before the row cascades them away.
  if (draft) {
    try {
      const r2Keys = await draftAttachmentR2Keys(c.env, draft.id);
      await db.prepare(`DELETE FROM drafts WHERE id = ?`).bind(draft.id).run();
      await deleteR2Keys(c.env, r2Keys);
    } catch {
      // best-effort
    }
  }
  return c.json({ ok: true, thread_id: sent.thread_id, message_id: sent.message_id, mailbox_id: acc.id });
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
