import type { Address, Attachment, Label, Mailbox, Message, ThreadSummary, User, Folder, SenderStatus } from "@shared/types";

// ---------- Row types ----------
export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: string;
  disabled: number;
  settings_json: string;
  created_at: number;
  last_login_at: number | null;
  totp_secret?: string | null;
  totp_enabled?: number;
  recovery_codes_json?: string;
}

export interface AccountRow {
  id: string;
  user_id: string;
  provider: "gmail" | "domain";
  domain_id: string | null;
  email: string;
  display_name: string;
  signature: string;
  created_at: number;
}

export interface DomainRow {
  id: string;
  user_id: string;
  name: string;
  zone_id: string | null;
  status: "pending" | "active" | "error";
  routing: "unconfigured" | "enabled" | "manual";
  sending: "cloudflare" | "resend" | "none";
  catch_all_account_id: string | null;
  error: string | null;
  dns_json: string;
  created_at: number;
  updated_at: number;
}

export interface ContactRow {
  id: string;
  account_id: string;
  email: string;
  name: string;
  screen_status: SenderStatus;
  screened_at: number | null;
  first_seen_at: number;
  last_seen_at: number;
  message_count: number;
}

export interface ThreadRow {
  id: string;
  account_id: string;
  gmail_thread_id: string;
  subject: string;
  custom_subject: string | null;
  snippet: string;
  bucket: Folder;
  unread: number;
  merged_into: string | null;
  note: string;
  has_attachments: number;
  participants_json: string;
  last_from_email: string;
  last_from_name: string;
  message_count: number;
  first_message_at: number;
  last_message_at: number;
  is_sent_only: number;
  label_id: string | null;
  label_source: string | null;
  important: number;
  important_source: string | null;
  spam_score: number | null;
  created_at: number;
  updated_at: number;
}

export interface MessageRow {
  id: string;
  account_id: string;
  thread_id: string;
  gmail_message_id: string;
  from_email: string;
  from_name: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to: string;
  subject: string;
  date: number;
  snippet: string;
  text_body: string;
  html_body: string;
  is_from_me: number;
  unread: number;
  message_id_header: string;
  in_reply_to: string;
  references_header: string;
  list_unsubscribe: string;
  gmail_labels_json: string;
  has_attachments: number;
  trackers_json: string;
  size_estimate: number;
  created_at: number;
}

export interface AttachmentRow {
  id: string;
  account_id: string;
  message_id: string;
  thread_id: string;
  gmail_attachment_id: string;
  filename: string;
  mime_type: string;
  size: number;
  content_id: string;
  is_inline: number;
  created_at: number;
  /** R2 object key when the blob is tiered out of D1 (>900 KB). */
  r2_key?: string | null;
}

export interface LabelRow {
  id: string;
  user_id: string;
  name: string;
  description: string;
  position: number;
  created_at: number;
}

export interface DraftAttachmentRow {
  id: string;
  draft_id: string;
  filename: string;
  mime_type: string;
  size: number;
  r2_key: string | null;
  data: unknown;
  created_at: number;
}

export interface DraftRow {
  id: string;
  account_id: string;
  thread_id: string | null;
  reply_to_message_id: string | null;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string;
  body_html: string;
  send_at: number | null;
  status: "draft" | "scheduled" | "sending" | "sent" | "failed";
  error: string | null;
  created_at: number;
  updated_at: number;
}

// ---------- Helpers ----------
export const uid = () => crypto.randomUUID();
export const now = () => Date.now();

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export const placeholders = (n: number) => Array(n).fill("?").join(",");

/** `IN (SELECT value FROM json_each(?))` fragment + params for an id list. One bind regardless of
 *  length — D1 caps bound params at 100, and empty lists simply match nothing. */
export function inClause(ids: string[]): { sql: string; params: string[] } {
  return { sql: "(SELECT value FROM json_each(?))", params: [JSON.stringify(ids)] };
}

/** Owner-wide sender decisions: the latest non-pending screen_status per email across all of the
 *  user's domain mailboxes (`screened_at` wins; a missing row means "pending"). */
export async function senderStatuses(db: D1Database, userId: string, emails: string[]): Promise<Map<string, "pending" | "allowed" | "blocked">> {
  const out = new Map<string, "pending" | "allowed" | "blocked">();
  if (!emails.length) return out;
  const inc = inClause(emails.map((e) => e.toLowerCase()));
  const rows = await db
    .prepare(
      `SELECT c.email, c.screen_status, COALESCE(c.screened_at, 0) AS sa FROM contacts c
       JOIN accounts a ON a.id = c.account_id
       WHERE a.user_id = ? AND a.provider = 'domain' AND c.screen_status <> 'pending' AND c.email IN ${inc.sql}
       ORDER BY sa DESC`
    )
    .bind(userId, ...inc.params)
    .all<{ email: string; screen_status: "allowed" | "blocked"; sa: number }>();
  for (const r of rows.results) if (!out.has(r.email)) out.set(r.email, r.screen_status);
  return out;
}

/** A domain mailbox the user owns, or null. Gmail accounts are invisible to the app. */
export async function ownedAccount(db: D1Database, userId: string, accountId: string): Promise<AccountRow | null> {
  return (await db.prepare(`SELECT * FROM accounts WHERE id = ? AND user_id = ? AND provider = 'domain'`).bind(accountId, userId).first<AccountRow>()) ?? null;
}

/** A row from an account-owned table, only if the account is one of the user's domain mailboxes. */
export async function ownedRow<T>(db: D1Database, table: string, id: string, userId: string): Promise<T | null> {
  return (
    (await db
      .prepare(`SELECT x.* FROM ${table} x JOIN accounts a ON a.id = x.account_id WHERE x.id = ? AND a.user_id = ? AND a.provider = 'domain'`)
      .bind(id, userId)
      .first<T>()) ?? null
  );
}

/** The mailbox that owns a thread, if it is one of the user's domain mailboxes. */
export async function accountForThread(db: D1Database, userId: string, threadId: string): Promise<AccountRow | null> {
  return (
    (await db
      .prepare(`SELECT a.* FROM accounts a JOIN threads t ON t.account_id = a.id WHERE t.id = ? AND a.user_id = ? AND a.provider = 'domain'`)
      .bind(threadId, userId)
      .first<AccountRow>()) ?? null
  );
}

/** Mailbox rows by id (domain mailboxes only). */
export async function accountsById(db: D1Database, userId: string, ids: string[]): Promise<Map<string, AccountRow>> {
  const map = new Map<string, AccountRow>();
  const uniq = [...new Set(ids)];
  if (!uniq.length) return map;
  const inc = inClause(uniq);
  const rows = await db
    .prepare(`SELECT * FROM accounts WHERE user_id = ? AND provider = 'domain' AND id IN ${inc.sql}`)
    .bind(userId, ...inc.params)
    .all<AccountRow>();
  for (const r of rows.results) map.set(r.id, r);
  return map;
}

/** All domain mailbox ids owned by a user. */
export async function domainAccountIds(db: D1Database, userId: string): Promise<string[]> {
  const rows = await db.prepare(`SELECT id FROM accounts WHERE user_id = ? AND provider = 'domain'`).bind(userId).all<{ id: string }>();
  return rows.results.map((r) => r.id);
}

export function safeJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

/** Run a possibly-large batch of statements, chunked to keep D1 happy. */
export async function runBatch(db: D1Database, stmts: D1PreparedStatement[], size = 40) {
  for (const part of chunk(stmts, size)) {
    if (part.length) await db.batch(part);
  }
}

// ---------- Mappers ----------
export function toUser(r: UserRow): User {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    disabled: !!r.disabled,
    settings: safeJson(r.settings_json, {}),
    created_at: r.created_at,
    two_factor_enabled: !!r.totp_enabled,
  };
}

export function toMailbox(r: AccountRow): Mailbox {
  return {
    id: r.id,
    email: r.email,
    display_name: r.display_name,
    domain_id: r.domain_id ?? null,
    signature: r.signature,
    created_at: r.created_at,
  };
}

export function toLabel(r: LabelRow): Label {
  return { id: r.id, name: r.name, description: r.description, position: r.position };
}

export function toThreadSummary(r: ThreadRow): ThreadSummary {
  return {
    id: r.id,
    mailbox_id: r.account_id,
    subject: r.custom_subject ?? r.subject,
    snippet: r.snippet,
    folder: r.bucket,
    unread: !!r.unread,
    important: !!r.important,
    label_id: r.label_id ?? null,
    has_attachments: !!r.has_attachments,
    participants: safeJson<Address[]>(r.participants_json, []),
    last_from: { email: r.last_from_email, name: r.last_from_name },
    message_count: r.message_count,
    last_message_at: r.last_message_at,
    sent_only: !!r.is_sent_only,
  };
}

export function toAttachment(r: AttachmentRow): Attachment {
  return {
    id: r.id,
    message_id: r.message_id,
    thread_id: r.thread_id,
    filename: r.filename,
    mime_type: r.mime_type,
    size: r.size,
    is_inline: !!r.is_inline,
    created_at: r.created_at,
  };
}

/**
 * Inline images arrive as `<img src="cid:...">` pointing at an attachment part. Rewrite them to the
 * attachment proxy so signatures, logos and embedded photos actually render.
 */
export function rewriteCidImages(html: string, messageId: string, attachments: AttachmentRow[]): string {
  if (!html || !html.includes("cid:")) return html;
  const byCid = new Map<string, string>();
  for (const a of attachments) {
    const cid = (a.content_id ?? "").replace(/^<|>$/g, "").trim().toLowerCase();
    if (cid) byCid.set(cid, a.id);
    // Some senders reference the filename instead of the Content-ID.
    const name = (a.filename ?? "").trim().toLowerCase();
    if (name && !byCid.has(name)) byCid.set(name, a.id);
  }
  if (byCid.size === 0) return html;
  return html.replace(/(["'(])cid:([^"')\s>]+)/gi, (whole, open: string, ref: string) => {
    const id = byCid.get(decodeURIComponent(ref).trim().toLowerCase());
    return id ? `${open}/api/messages/${messageId}/attachments/${id}` : whole;
  });
}

export function toMessage(r: MessageRow, attachments: AttachmentRow[] = []): Message {
  return {
    id: r.id,
    thread_id: r.thread_id,
    from: { email: r.from_email, name: r.from_name },
    to: safeJson<Address[]>(r.to_json, []),
    cc: safeJson<Address[]>(r.cc_json, []),
    bcc: safeJson<Address[]>(r.bcc_json, []),
    reply_to: r.reply_to,
    subject: r.subject,
    date: r.date,
    snippet: r.snippet,
    text_body: r.text_body,
    html_body: rewriteCidImages(r.html_body, r.id, attachments),
    is_from_me: !!r.is_from_me,
    unread: !!r.unread,
    has_attachments: !!r.has_attachments,
    trackers: safeJson<string[]>(r.trackers_json, []),
    list_unsubscribe: r.list_unsubscribe,
    attachments: attachments.map((a) => toAttachment(a)),
  };
}

export async function logSync(_db: D1Database, accountId: string | null, level: "info" | "warn" | "error", message: string) {
  try {
    console[level === "info" ? "log" : level](JSON.stringify({ src: "sync", account_id: accountId, level, message: message.slice(0, 2000) }));
  } catch {
    // ignore
  }
}
