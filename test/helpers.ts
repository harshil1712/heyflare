import { env, SELF } from "cloudflare:test";
import type { Env } from "../src/worker/env";
import type { AccountRow, UserRow } from "../src/worker/db";
import { hashPassword } from "../src/worker/auth";
import type { ParsedMessage } from "../src/worker/mime";
import type { Address, SenderStatus } from "../src/shared/types";

export function testEnv(): Env {
  return env as unknown as Env;
}

export function addr(email: string, name = ""): Address {
  return { email: email.toLowerCase(), name };
}

let seq = 0;

export function makeParsed(partial: Partial<ParsedMessage> & { externalId?: string; threadId?: string }): ParsedMessage {
  const id = partial.externalId ?? `m${++seq}`;
  const from = partial.from ?? addr("sender@example.com", "Sender");
  const to = partial.to ?? [addr("me@example.com")];
  const date = partial.date ?? Date.now();
  const subject = partial.subject ?? "Hello";
  const text = partial.text ?? "Body text";
  const fromMe = partial.isFromMe ?? false;
  return {
    externalId: id,
    threadId: partial.threadId ?? `t-${id}`,
    snippet: partial.snippet ?? text.slice(0, 120),
    sizeEstimate: partial.sizeEstimate ?? 100,
    headers: partial.headers ?? {},
    from,
    to,
    cc: partial.cc ?? [],
    bcc: partial.bcc ?? [],
    replyTo: partial.replyTo ?? "",
    subject,
    date,
    messageId: partial.messageId ?? `<${id}@mail.example.com>`,
    inReplyTo: partial.inReplyTo ?? "",
    references: partial.references ?? "",
    listUnsubscribe: partial.listUnsubscribe ?? "",
    listId: partial.listId ?? "",
    precedence: partial.precedence ?? "",
    autoSubmitted: partial.autoSubmitted ?? "",
    isFromMe: fromMe,
    unread: partial.unread ?? !fromMe,
    text,
    html: partial.html ?? "",
    attachments: partial.attachments ?? [],
  };
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function insertSession(userId: string): Promise<string> {
  const id = crypto.randomUUID().replaceAll("-", "");
  const t = Date.now();
  await testEnv()
    .DB.prepare(`INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, NULL)`)
    .bind(id, userId, t, t + SESSION_TTL_MS)
    .run();
  return id;
}

/** Authenticated API request through the real Worker. */
export async function api(sessionId: string, path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`http://localhost/api${path}`, {
    ...init,
    headers: { cookie: `hey_session=${sessionId}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

export async function seedUser(opts: { email?: string; name?: string; password?: string; settings?: object } = {}): Promise<UserRow> {
  const db = testEnv().DB;
  const email = (opts.email ?? `owner-${crypto.randomUUID()}@example.com`).toLowerCase();
  const password = opts.password ?? "password123";
  const t = Date.now();
  const user: UserRow = {
    id: crypto.randomUUID(),
    email,
    name: opts.name ?? "Owner",
    password_hash: await hashPassword(password),
    role: "owner",
    disabled: 0,
    settings_json: JSON.stringify(opts.settings ?? {}),
    created_at: t,
    last_login_at: t,
  };
  await db
    .prepare(`INSERT INTO users (id, email, name, password_hash, role, disabled, settings_json, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`)
    .bind(user.id, user.email, user.name, user.password_hash, user.role, user.settings_json, user.created_at, user.last_login_at)
    .run();
  return user;
}

export async function seedMailbox(
  userId: string,
  opts: { email?: string; domainId?: string | null; id?: string; provider?: "gmail" | "domain"; createdAt?: number } = {}
): Promise<AccountRow> {
  const db = testEnv().DB;
  const t = Date.now();
  const id = opts.id ?? crypto.randomUUID();
  const email = (opts.email ?? `me-${crypto.randomUUID()}@example.com`).toLowerCase();
  const provider = opts.provider ?? "domain";
  await db
    .prepare(
      `INSERT INTO accounts (id, user_id, provider, domain_id, email, display_name, signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?)`
    )
    .bind(id, userId, provider, opts.domainId ?? null, email, email.split("@")[0], opts.createdAt ?? t)
    .run();
  return (await db.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(id).first<AccountRow>())!;
}

export async function seedContact(accountId: string, email: string, screenStatus: SenderStatus = "pending", opts: { name?: string } = {}) {
  const db = testEnv().DB;
  const t = Date.now();
  await db
    .prepare(
      `INSERT INTO contacts (id, account_id, email, name, screen_status, screened_at, first_seen_at, last_seen_at, message_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
    )
    .bind(crypto.randomUUID(), accountId, email.toLowerCase(), opts.name ?? "", screenStatus, t, t, t)
    .run();
}

export async function seedDomain(userId: string, name: string, opts: { catchAllAccountId?: string | null; zoneId?: string | null } = {}) {
  const db = testEnv().DB;
  const t = Date.now();
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO domains (id, user_id, name, zone_id, status, routing, sending, catch_all_account_id, error, dns_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 'enabled', 'none', ?, NULL, '[]', ?, ?)`
    )
    .bind(id, userId, name.toLowerCase(), opts.zoneId ?? null, opts.catchAllAccountId ?? null, t, t)
    .run();
  return { id, name: name.toLowerCase() };
}

export async function seedThread(
  accountId: string,
  opts: {
    bucket?: string;
    unread?: number;
    subject?: string;
    last_message_at?: number;
    last_from_email?: string;
    last_from_name?: string;
    is_sent_only?: number;
    has_attachments?: number;
    important?: number;
    important_source?: string | null;
    label_id?: string | null;
    label_source?: string | null;
    spam_score?: number | null;
    gmail_thread_id?: string;
    updated_at?: number;
  } = {}
): Promise<{ id: string }> {
  const db = testEnv().DB;
  const t = Date.now();
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO threads (id, account_id, gmail_thread_id, subject, snippet, bucket, unread, has_attachments, last_from_email, last_from_name, message_count, first_message_at, last_message_at, is_sent_only, label_id, label_source, important, important_source, spam_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      accountId,
      opts.gmail_thread_id ?? `gt-${id}`,
      opts.subject ?? "Thread subject",
      "snippet",
      opts.bucket ?? "inbox",
      opts.unread ?? 0,
      opts.has_attachments ?? 0,
      opts.last_from_email ?? "sender@example.com",
      opts.last_from_name ?? "Sender",
      1,
      opts.last_message_at ?? t,
      opts.last_message_at ?? t,
      opts.is_sent_only ?? 0,
      opts.label_id ?? null,
      opts.label_source ?? null,
      opts.important ?? 0,
      opts.important_source ?? null,
      opts.spam_score ?? null,
      t,
      opts.updated_at ?? t
    )
    .run();
  return { id };
}

export async function seedMessage(
  accountId: string,
  threadId: string,
  opts: { from_email?: string; from_name?: string; is_from_me?: number; unread?: number; date?: number; subject?: string; text?: string; gmail_message_id?: string; message_id_header?: string } = {}
): Promise<{ id: string }> {
  const db = testEnv().DB;
  const t = Date.now();
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO messages (id, account_id, thread_id, gmail_message_id, from_email, from_name, to_json, cc_json, bcc_json, reply_to, subject, date, snippet, text_body, html_body, is_from_me, unread, message_id_header, in_reply_to, references_header, list_unsubscribe, gmail_labels_json, has_attachments, trackers_json, size_estimate, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '', ?, ?, ?, ?, '', ?, ?, ?, '', '', '', '[]', 0, '[]', 0, ?)`
    )
    .bind(
      id,
      accountId,
      threadId,
      opts.gmail_message_id ?? `gm-${id}`,
      opts.from_email ?? "sender@example.com",
      opts.from_name ?? "",
      opts.subject ?? "Subject",
      opts.date ?? t,
      opts.text ?? "body",
      opts.text ?? "body",
      opts.is_from_me ?? 0,
      opts.unread ?? 0,
      opts.message_id_header ?? `<${id}@example.com>`,
      t
    )
    .run();
  return { id };
}

/** A fake Workers AI binding whose run() answers whatever `impl` returns. */
export function fakeAi(impl: (model: string, input: any) => Promise<unknown> | unknown): Ai {
  return { run: (model: string, input: any) => Promise.resolve(impl(model, input)) } as unknown as Ai;
}
