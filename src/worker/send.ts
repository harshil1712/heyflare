import type { Env } from "./env";
import type { AccountRow, DraftAttachmentRow, MessageRow, ThreadRow } from "./db";
import { now, safeJson, uid, logSync } from "./db";
import { b64Encode, type OutgoingAttachment, type ParsedMessage } from "./mime";
import { htmlToText } from "./sanitize";
import { ingestParsed } from "./ingest";
import { loadDraftAttachmentBytes, draftAttachmentR2Keys, deleteR2Keys } from "./blobs";
import type { Address } from "@shared/types";

export interface SendParams {
  thread_id?: string | null;
  reply_to_message_id?: string | null;
  to: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject: string;
  body_html: string;
  attachments?: OutgoingAttachment[];
}

/** Load a draft's stored files as outbound attachments. */
export async function draftAttachments(env: Env, draftId: string): Promise<OutgoingAttachment[]> {
  const rows = await env.DB.prepare(`SELECT * FROM draft_attachments WHERE draft_id = ? ORDER BY created_at ASC`).bind(draftId).all<DraftAttachmentRow>();
  const out: OutgoingAttachment[] = [];
  for (const r of rows.results) {
    const bytes = await loadDraftAttachmentBytes(env, r);
    if (!bytes) throw new Error("attachment_missing");
    out.push({ filename: r.filename, mime_type: r.mime_type, data_base64: b64Encode(bytes) });
  }
  return out;
}

export async function sendMail(env: Env, account: AccountRow, p: SendParams): Promise<{ thread_id: string; message_id: string }> {
  const db = env.DB;
  let thread: ThreadRow | null = null;
  let replyTo: MessageRow | null = null;
  if (p.thread_id) {
    thread = await db.prepare(`SELECT * FROM threads WHERE id = ? AND account_id = ?`).bind(p.thread_id, account.id).first<ThreadRow>();
    if (!thread) throw new Error("thread_not_found");
    if (p.reply_to_message_id) {
      replyTo = await db.prepare(`SELECT * FROM messages WHERE id = ? AND account_id = ?`).bind(p.reply_to_message_id, account.id).first<MessageRow>();
    }
    if (!replyTo) {
      replyTo = await db
        .prepare(`SELECT * FROM messages WHERE thread_id = ? AND account_id = ? ORDER BY date DESC LIMIT 1`)
        .bind(thread.id, account.id)
        .first<MessageRow>();
    }
  }
  let subject = (p.subject ?? "").trim();
  if (!subject && thread) subject = `Re: ${thread.subject}`;
  let inReplyTo = "";
  let references = "";
  if (replyTo) {
    inReplyTo = replyTo.message_id_header;
    references = [replyTo.references_header, replyTo.message_id_header].filter(Boolean).join(" ");
  }
  const from: Address = { email: account.email, name: account.display_name };
  return sendFromDomainMailbox(env, account, p, { thread, replyTo, subject, inReplyTo, references, from });
}

// ---------- Domain mailboxes: Cloudflare Email Sending or Resend ----------
interface DomainSendCtx {
  thread: ThreadRow | null;
  replyTo: MessageRow | null;
  subject: string;
  inReplyTo: string;
  references: string;
  from: Address;
}

const fmt = (a: Address) => (a.name ? `${a.name.replace(/[<>"]/g, "")} <${a.email}>` : a.email);

/**
 * Cloudflare's Email Service takes an address as a plain string or as `{email, name}`. It does not
 * document the `Name <addr>` form, so say it the way the API asks rather than hoping its parser is
 * forgiving.
 */
const addr = (a: Address) => (a.name ? { email: a.email, name: a.name.replace(/[<>"]/g, "") } : a.email);

/**
 * The headers Cloudflare will accept from us. Its allowlist is narrow and unforgiving: a header
 * that is not on it — or that it considers its own — fails the *whole* send rather than being
 * dropped. `Message-ID` is the one that matters here, because Cloudflare generates its own and
 * rejects ours with E_HEADER_NOT_ALLOWED; every message this app sent through the binding carried
 * one, so every one of them was refused. Threading headers are allowlisted and stay.
 */
const CF_ALLOWED_HEADERS = new Set(["in-reply-to", "references"]);
const cfHeaders = (h: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(h).filter(([k]) => CF_ALLOWED_HEADERS.has(k.toLowerCase()) || k.toLowerCase().startsWith("x-")));

/**
 * Cloudflare reports why it would not send as an `E_`-prefixed code. The codes worth translating
 * are the ones a person can act on — the domain is not set up, or the recipient is not allowed —
 * because otherwise the failure reads as though the app is broken when the account is not finished.
 */
function cloudflareSendReason(e: unknown): string {
  const raw = (e as Error)?.message ?? String(e);
  const code = (e as { code?: string })?.code ?? /E_[A-Z_]+/.exec(raw)?.[0] ?? "";
  const said: Record<string, string> = {
    E_SENDER_DOMAIN_NOT_AVAILABLE: "that domain isn't onboarded to Cloudflare Email Sending yet",
    E_SENDER_NOT_VERIFIED: "that sending domain isn't verified with Cloudflare yet",
    E_RECIPIENT_NOT_ALLOWED: "Cloudflare won't deliver to that recipient from this domain yet",
    E_RECIPIENT_SUPPRESSED: "that recipient is on Cloudflare's suppression list",
    E_HEADER_NOT_ALLOWED: "Cloudflare rejected one of the message headers",
    E_DAILY_LIMIT_EXCEEDED: "the daily send limit for this domain has been reached",
    E_RATE_LIMIT_EXCEEDED: "Cloudflare is rate limiting sends from this domain",
    E_CONTENT_TOO_LARGE: "the message is larger than Cloudflare will accept",
  };
  return said[code] ? `${said[code]} (${code})` : raw.slice(0, 300);
}

const b64ToBytes = (b64: string): ArrayBuffer => {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

async function sendFromDomainMailbox(env: Env, account: AccountRow, p: SendParams, ctx: DomainSendCtx): Promise<{ thread_id: string; message_id: string }> {
  const db = env.DB;
  const domain = account.email.split("@")[1] || "localhost";
  // Ours until a provider tells us otherwise. Cloudflare stamps its own Message-ID and will not
  // accept one from us, so the copy we keep has to adopt whatever it used — the reply that comes
  // back will quote that, and threading matches on it.
  let messageId = `<${uid()}@${domain}>`;
  const text = htmlToText(p.body_html);
  const headers: Record<string, string> = { "Message-ID": messageId };
  if (ctx.inReplyTo) headers["In-Reply-To"] = ctx.inReplyTo;
  if (ctx.references) headers["References"] = ctx.references;
  const to = p.to.map(fmt);
  const cc = (p.cc ?? []).map(fmt);
  const bcc = (p.bcc ?? []).map(fmt);
  const attachments = p.attachments ?? [];

  if (env.EMAIL && typeof env.EMAIL.send === "function") {
    try {
      const sent = await env.EMAIL.send({
        from: addr(ctx.from),
        to: p.to.map(addr),
        cc: cc.length ? (p.cc ?? []).map(addr) : undefined,
        bcc: bcc.length ? (p.bcc ?? []).map(addr) : undefined,
        subject: ctx.subject,
        html: p.body_html,
        text,
        headers: cfHeaders(headers),
        attachments: attachments.map((a) => ({ filename: a.filename, type: a.mime_type, content: a.data_base64, disposition: "attachment" })),
      });
      // Only if it really looks like a Message-ID; the field is documented only as a "unique email
      // ID", so anything that is not an addr-spec is a tracking handle and no use for threading.
      const given = (sent as { messageId?: string } | undefined)?.messageId?.trim();
      if (given && given.includes("@")) messageId = given.startsWith("<") ? given : `<${given}>`;
    } catch (e) {
      console.error("cloudflare_send_failed", (e as { code?: string })?.code, (e as Error)?.message);
      throw new Error(`cloudflare_send_failed: ${cloudflareSendReason(e)}`);
    }
  } else if (env.RESEND_API_KEY) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: fmt(ctx.from),
        to,
        cc: cc.length ? cc : undefined,
        bcc: bcc.length ? bcc : undefined,
        subject: ctx.subject,
        html: p.body_html,
        text,
        headers,
        attachments: attachments.map((a) => ({ filename: a.filename, content: a.data_base64 })),
      }),
    });
    if (!res.ok) throw new Error(`resend_failed: ${(await res.text()).slice(0, 300)}`);
  } else {
    throw new Error("sending_not_configured");
  }

  // Store the sent message locally (with its attachments) so it shows up immediately. The provider
  // already accepted the mail: a failure here must be logged, not thrown — a scheduled send would
  // otherwise be marked failed and sent again.
  const t = now();
  const parsed: ParsedMessage = {
    externalId: messageId,
    threadId: ctx.thread?.gmail_thread_id ?? uid(),
    snippet: text.replace(/\s+/g, " ").trim().slice(0, 200),
    sizeEstimate: p.body_html.length,
    headers: {},
    from: ctx.from,
    to: p.to,
    cc: p.cc ?? [],
    bcc: p.bcc ?? [],
    replyTo: "",
    subject: ctx.subject,
    date: t,
    messageId,
    inReplyTo: ctx.inReplyTo,
    references: ctx.references,
    listUnsubscribe: "",
    listId: "",
    precedence: "",
    autoSubmitted: "",
    isFromMe: true,
    unread: false,
    text,
    html: p.body_html,
    attachments: attachments.map((a) => ({
      attachmentId: uid(),
      filename: a.filename,
      mimeType: a.mime_type,
      size: Math.ceil((a.data_base64.replace(/\s+/g, "").length * 3) / 4),
      contentId: "",
      isInline: false,
      blob: b64ToBytes(a.data_base64),
    })),
  };
  let localThreadId = ctx.thread?.id ?? "";
  let localMessageId = "";
  try {
    await ingestParsed(env, account, [parsed]);
    const row = await db.prepare(`SELECT id, thread_id FROM messages WHERE account_id = ? AND gmail_message_id = ?`).bind(account.id, messageId).first<{ id: string; thread_id: string }>();
    localThreadId = row?.thread_id ?? localThreadId;
    localMessageId = row?.id ?? "";
  } catch (e) {
    await logSync(db, account.id, "error", `Sent copy not stored for ${messageId}: ${(e as Error).message}`);
  }
  if (localThreadId) {
    await db.prepare(`UPDATE threads SET unread = 0, updated_at = ? WHERE id = ? AND account_id = ?`).bind(now(), localThreadId, account.id).run();
  }
  return { thread_id: localThreadId, message_id: localMessageId };
}

/**
 * Send one scheduled draft. Claims the row first (`scheduled` → `sending`, guarded on the exact
 * `send_at`), so a rescheduled, cancelled or already-sent call is a no-op — Workflow retries and the
 * daily backstop can never double-send. Send failures mark the draft 'failed'; they do not throw.
 */
export async function sendScheduledDraft(env: Env, draftId: string, expectedSendAt: number): Promise<"sent" | "failed" | "stale"> {
  const db = env.DB;
  const claimed = await db
    .prepare(`UPDATE drafts SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'scheduled' AND send_at = ?`)
    .bind(now(), draftId, expectedSendAt)
    .run();
  if (!claimed.meta.changes) return "stale";
  const d = await db.prepare(`SELECT * FROM drafts WHERE id = ?`).bind(draftId).first<any>();
  const account = d ? await db.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(d.account_id).first<AccountRow>() : null;
  if (!d || !account) return "stale";
  try {
    await sendMail(env, account, {
      thread_id: d.thread_id,
      reply_to_message_id: d.reply_to_message_id,
      to: safeJson<Address[]>(d.to_json, []),
      cc: safeJson<Address[]>(d.cc_json, []),
      bcc: safeJson<Address[]>(d.bcc_json, []),
      subject: d.subject,
      body_html: d.body_html,
      attachments: await draftAttachments(env, draftId),
    });
  } catch (e) {
    const msg = ((e as Error).message ?? "send failed").slice(0, 1000);
    await db.prepare(`UPDATE drafts SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`).bind(msg, now(), draftId).run();
    try {
      const { notifySendFailed } = await import("./push");
      await notifySendFailed(env, account.user_id, d.subject ?? "");
    } catch {
      // best-effort
    }
    return "failed";
  }
  // The provider accepted: delete the draft first so a cleanup error can never mark it
  // failed and send the message twice. Read the r2_keys before the row cascades them away.
  try {
    const r2Keys = await draftAttachmentR2Keys(env, draftId);
    await db.prepare(`DELETE FROM drafts WHERE id = ?`).bind(draftId).run();
    await deleteR2Keys(env, r2Keys);
  } catch {
    // best-effort
  }
  return "sent";
}

/** Daily backstop for sends whose Workflow timer didn't fire (or couldn't be created),
 *  plus recovery for drafts stuck 'sending' after a crash mid-send. */
export async function processScheduledSends(env: Env): Promise<number> {
  const db = env.DB;
  const t = now();
  // A draft claimed over an hour ago died mid-flight — surface it instead of losing it.
  await db
    .prepare(`UPDATE drafts SET status = 'failed', error = ?, updated_at = ? WHERE status = 'sending' AND updated_at < ?`)
    .bind("Sending was interrupted. Check Sent before sending again.", t, t - 3_600_000)
    .run();
  const due = await db
    .prepare(
      `SELECT d.* FROM drafts d JOIN accounts a ON a.id = d.account_id
       WHERE a.provider = 'domain' AND d.status = 'scheduled' AND d.send_at IS NOT NULL AND d.send_at <= ? LIMIT 10`
    )
    .bind(t)
    .all<any>();
  let sent = 0;
  for (const d of due.results) {
    if ((await sendScheduledDraft(env, d.id, d.send_at)) === "sent") sent++;
  }
  return sent;
}
