// Sending domain mail. Every send goes through a saved draft; sendScheduledDraft is the one
// code path that claims, sends and cleans it up. Provider is Cloudflare Email Sending (EMAIL).
import type { Env } from "./env";
import type { AccountRow, DraftRow, MessageRow, ThreadRow } from "./db";
import { now, safeJson, uid } from "./db";
import type { OutgoingAttachment, ParsedMessage } from "./mime";
import { htmlToText } from "./sanitize";
import { recordSent } from "./ingest";
import { deleteDraft, getBytes, draftKey } from "./blobs";
import { notifySendFailed } from "./push";
import type { Address } from "@shared/types";

/**
 * Cloudflare's Email Service takes an address as a plain string or as `{email, name}`. It does not
 * document the `Name <addr>` form, so say it the way the API asks rather than hoping its parser is
 * forgiving.
 */
const cfAddr = (a: Address) => (a.name ? { email: a.email, name: a.name.replace(/[<>"]/g, "") } : a.email);

/**
 * Cloudflare reports why it would not send as an `E_`-prefixed code. The codes worth translating
 * are the ones a person can act on — the domain is not set up, or the recipient is not allowed —
 * because otherwise the failure reads as though the app is broken when the account is not finished.
 */
function cloudflareSendReason(e: unknown): string {
  const raw = (e as Error)?.message ?? String(e);
  const code = (e as { code?: string })?.code ?? /E_[A-Z_]+/.exec(raw)?.[0] ?? "";
  const said: Record<string, string> = {
    E_SENDER_DOMAIN_NOT_AVAILABLE: "That domain isn't onboarded to Cloudflare Email Sending yet.",
    E_SENDER_NOT_VERIFIED: "That sending domain isn't verified with Cloudflare yet.",
    E_RECIPIENT_NOT_ALLOWED: "Cloudflare won't deliver to that recipient from this domain yet.",
    E_RECIPIENT_SUPPRESSED: "That recipient is on Cloudflare's suppression list.",
    E_HEADER_NOT_ALLOWED: "Cloudflare rejected one of the message headers.",
    E_DAILY_LIMIT_EXCEEDED: "The daily send limit for this domain has been reached.",
    E_RATE_LIMIT_EXCEEDED: "Cloudflare is rate limiting sends from this domain.",
    E_CONTENT_TOO_LARGE: "The message is larger than Cloudflare will accept.",
  };
  return said[code] ? `${said[code]} (${code})` : raw.slice(0, 300);
}

/** Load a draft's stored files as outbound attachments. */
async function draftAttachments(env: Env, draftId: string): Promise<OutgoingAttachment[]> {
  const rows = await env.DB.prepare(`SELECT id, filename, mime_type FROM draft_attachments WHERE draft_id = ? ORDER BY created_at ASC`).bind(draftId).all<{ id: string; filename: string; mime_type: string }>();
  const out: OutgoingAttachment[] = [];
  for (const r of rows.results) {
    const bytes = await getBytes(env, draftKey(draftId, r.id));
    // A listed file whose bytes are gone must stop the send, not silently drop the file.
    if (!bytes) throw new Error("A file on this draft is missing. Re-attach it and try again.");
    out.push({ filename: r.filename, mimeType: r.mime_type, bytes });
  }
  return out;
}

/**
 * Send a draft from its domain mailbox via Cloudflare Email Sending, then store the sent copy.
 * Cloudflare stamps its own Message-ID and will not accept one of ours — the stored copy adopts
 * whatever it used, so reply threading matches.
 */
async function sendMail(env: Env, d: DraftRow, account: AccountRow): Promise<void> {
  const db = env.DB;
  const to = safeJson<Address[]>(d.to_json, []);
  const cc = safeJson<Address[]>(d.cc_json, []);
  const bcc = safeJson<Address[]>(d.bcc_json, []);
  const attachments = await draftAttachments(env, d.id);

  let replyTo: MessageRow | null = null;
  if (d.thread_id) {
    const thread = await db.prepare(`SELECT * FROM threads WHERE id = ? AND account_id = ?`).bind(d.thread_id, account.id).first<ThreadRow>();
    if (!thread) throw new Error("The conversation this draft replies to no longer exists.");
    replyTo = d.reply_to_message_id
      ? await db.prepare(`SELECT * FROM messages WHERE id = ? AND account_id = ?`).bind(d.reply_to_message_id, account.id).first<MessageRow>()
      : null;
    if (!replyTo) {
      replyTo = await db
        .prepare(`SELECT * FROM messages WHERE thread_id = ? AND account_id = ? ORDER BY date DESC LIMIT 1`)
        .bind(thread.id, account.id)
        .first<MessageRow>();
    }
    if (!d.subject.trim()) d.subject = `Re: ${thread.subject}`;
  }
  const subject = d.subject.trim();
  const inReplyTo = replyTo?.message_id_header ?? "";
  const references = replyTo ? [replyTo.references_header, replyTo.message_id_header].filter(Boolean).join(" ") : "";

  const domain = account.email.split("@")[1] || "localhost";
  // Ours until the provider tells us otherwise; adopted below if Cloudflare reports its own.
  let messageId = `<${uid()}@${domain}>`;
  const text = htmlToText(d.body_html);
  const headers: Record<string, string> = {};
  if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
  if (references) headers["References"] = references;

  try {
    const sent = await env.EMAIL.send({
      from: cfAddr({ email: account.email, name: account.display_name }),
      to: to.map(cfAddr),
      cc: cc.length ? cc.map(cfAddr) : undefined,
      bcc: bcc.length ? bcc.map(cfAddr) : undefined,
      subject,
      html: d.body_html,
      text,
      headers,
      attachments: attachments.map((a) => ({
        filename: a.filename,
        type: a.mimeType,
        content: Buffer.from(a.bytes).toString("base64"),
        disposition: "attachment",
      })),
    });
    // Only if it really looks like a Message-ID; the field is documented only as a "unique email
    // ID", so anything that is not an addr-spec is a tracking handle and no use for threading.
    const given = (sent as { messageId?: string } | undefined)?.messageId?.trim();
    if (given && given.includes("@")) messageId = given.startsWith("<") ? given : `<${given}>`;
  } catch (e) {
    console.error(JSON.stringify({ src: "send", level: "error", message: `send failed: ${(e as { code?: string })?.code} ${(e as Error)?.message}` }));
    throw new Error(cloudflareSendReason(e));
  }

  // Store the sent message locally (with its attachments) so it shows up immediately. The provider
  // already accepted the mail: a failure here must be logged, not thrown — a scheduled send would
  // otherwise be marked failed and sent again.
  const parsed: ParsedMessage = {
    messageId,
    from: { email: account.email, name: account.display_name ?? "" },
    to,
    cc,
    bcc,
    replyTo: "",
    subject,
    date: now(),
    inReplyTo,
    references,
    listUnsubscribe: "",
    text,
    html: d.body_html,
    attachments: attachments.map((a) => ({
      filename: a.filename,
      mimeType: a.mimeType,
      contentId: "",
      isInline: false,
      bytes: a.bytes,
    })),
  };
  try {
    await recordSent(env, account, parsed, d.thread_id);
  } catch (e) {
    console.error(JSON.stringify({ src: "send", level: "error", message: `Sent copy not stored for ${messageId}: ${(e as Error).message}` }));
  }
}

interface SendResult {
  status: "sent" | "failed" | "stale";
  error?: string;
}

/**
 * Send one scheduled draft — the ONE code path that claims, sends and cleans up a draft.
 * Claims the row first (`scheduled` → `sending`, guarded on the exact `send_at`), so a
 * rescheduled, cancelled or already-sent call is a no-op — Workflow retries and the daily
 * backstop can never double-send. Send failures mark the draft 'failed'; they do not throw.
 */
export async function sendScheduledDraft(env: Env, draftId: string, expectedSendAt: number): Promise<SendResult> {
  const db = env.DB;
  const claimed = await db
    .prepare(`UPDATE drafts SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'scheduled' AND send_at = ?`)
    .bind(now(), draftId, expectedSendAt)
    .run();
  if (!claimed.meta.changes) return { status: "stale" };
  const d = await db.prepare(`SELECT * FROM drafts WHERE id = ?`).bind(draftId).first<DraftRow>();
  const account = d && (await db.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(d.account_id).first<AccountRow>());
  if (!d || !account) return { status: "stale" };
  try {
    await sendMail(env, d, account);
  } catch (e) {
    const msg = ((e as Error).message ?? "send failed").slice(0, 1000);
    await db.prepare(`UPDATE drafts SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`).bind(msg, now(), draftId).run();
    return { status: "failed", error: msg };
  }
  // The provider accepted: delete the draft first so a cleanup error can never mark it
  // failed and send the message twice.
  try {
    await deleteDraft(env, draftId);
  } catch {
    // best-effort
  }
  return { status: "sent" };
}

/** sendScheduledDraft plus the failure notification — used by the timer and the daily backstop. */
export async function runDueSend(env: Env, draftId: string, at: number): Promise<SendResult> {
  const r = await sendScheduledDraft(env, draftId, at);
  if (r.status === "failed") {
    const row = await env.DB.prepare(`SELECT d.subject, a.user_id FROM drafts d JOIN accounts a ON a.id = d.account_id WHERE d.id = ?`).bind(draftId).first<{ subject: string; user_id: string }>();
    if (row) await notifySendFailed(env, row.user_id, row.subject ?? "").catch(() => {});
  }
  return r;
}

/** Daily backstop for sends whose Workflow timer didn't fire (or couldn't be created),
 *  plus recovery for drafts stuck 'sending' after a crash mid-send. */
export async function processScheduledSends(env: Env): Promise<void> {
  const db = env.DB;
  const t = now();
  // A draft claimed over an hour ago died mid-flight — surface it instead of losing it.
  await db
    .prepare(`UPDATE drafts SET status = 'failed', error = ?, updated_at = ? WHERE status = 'sending' AND updated_at < ?`)
    .bind("Sending was interrupted. Check Sent before sending again.", t, t - 3_600_000)
    .run();
  const due = await db
    .prepare(`SELECT d.id, d.send_at FROM drafts d JOIN accounts a ON a.id = d.account_id WHERE a.provider = 'domain' AND d.status = 'scheduled' AND d.send_at <= ? LIMIT 10`)
    .bind(t)
    .all<{ id: string; send_at: number }>();
  for (const d of due.results) await runDueSend(env, d.id, d.send_at);
}
