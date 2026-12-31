import { env, SELF } from "cloudflare:test";
import type { Env } from "../src/worker/env";
import type { AccountRow, ThreadRow, UserRow } from "../src/worker/db";
import { receiveMessage, recordSent } from "../src/worker/ingest";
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

export function makeParsed(partial: Partial<ParsedMessage> = {}): ParsedMessage {
  const id = `m${++seq}`;
  return {
    messageId: partial.messageId ?? `<${id}@mail.example.com>`,
    from: partial.from ?? addr("sender@example.com", "Sender"),
    to: partial.to ?? [addr("me@example.com")],
    cc: partial.cc ?? [],
    bcc: partial.bcc ?? [],
    replyTo: partial.replyTo ?? "",
    subject: partial.subject ?? "Hello",
    date: partial.date ?? Date.now(),
    inReplyTo: partial.inReplyTo ?? "",
    references: partial.references ?? "",
    listUnsubscribe: partial.listUnsubscribe ?? "",
    text: partial.text ?? "Body text",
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
    headers: { cookie: `hey_session=${sessionId}`, ...(init.body instanceof FormData ? {} : { "content-type": "application/json" }), ...(init.headers ?? {}) },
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
    settings_json: JSON.stringify(opts.settings ?? {}),
    created_at: t,
  };
  await db
    .prepare(`INSERT INTO users (id, email, name, password_hash, settings_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(user.id, user.email, user.name, user.password_hash, user.settings_json, user.created_at)
    .run();
  return user;
}

export async function seedMailbox(
  userId: string,
  opts: { email?: string; domainId?: string | null; id?: string; createdAt?: number } = {}
): Promise<AccountRow> {
  const db = testEnv().DB;
  const t = Date.now();
  const id = opts.id ?? crypto.randomUUID();
  const email = (opts.email ?? `me-${crypto.randomUUID()}@example.com`).toLowerCase();
  await db
    .prepare(
      `INSERT INTO accounts (id, user_id, domain_id, email, display_name, signature, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?)`
    )
    .bind(id, userId, opts.domainId ?? null, email, email.split("@")[0], opts.createdAt ?? t)
    .run();
  return (await db.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(id).first<AccountRow>())!;
}

export async function seedContact(accountId: string, email: string, screenStatus: SenderStatus = "pending", opts: { name?: string } = {}) {
  const db = testEnv().DB;
  const t = Date.now();
  await db
    .prepare(
      `INSERT INTO contacts (id, account_id, email, name, screen_status, screened_at, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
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
      `INSERT INTO domains (id, user_id, name, zone_id, status, catch_all_account_id, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, NULL, ?, ?)`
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
      `INSERT INTO messages (id, account_id, thread_id, gmail_message_id, from_email, from_name, to_json, cc_json, bcc_json, reply_to, subject, date, snippet, text_body, html_body, is_from_me, unread, message_id_header, in_reply_to, references_header, list_unsubscribe, has_attachments, trackers_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '', ?, ?, ?, ?, '', ?, ?, ?, '', '', '', 0, '[]', ?)`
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

const threadOf = (messageId: string) =>
  testEnv().DB.prepare(`SELECT t.* FROM threads t JOIN messages m ON m.thread_id = t.id WHERE m.message_id_header = ?`).bind(messageId).first<ThreadRow>();

/** Deliver a message and return the thread it landed in, or null for a duplicate. */
export async function receive(env: Env, account: AccountRow, p: ParsedMessage): Promise<ThreadRow | null> {
  return (await receiveMessage(env, account, p)) && threadOf(p.messageId);
}

/** Store a sent copy and return its thread. */
export async function recordSentThread(env: Env, account: AccountRow, p: ParsedMessage, threadId: string | null): Promise<ThreadRow> {
  await recordSent(env, account, p, threadId);
  return (await threadOf(p.messageId))!;
}

/** A fake AI Search namespace: instances by id, item upload/list/delete, canned search hits. */
export function fakeKnowledge() {
  const calls = { get: [] as string[], create: [] as string[], delete: [] as string[] };
  interface Item { id: string; key: string; file_size: number; status: string }
  const stores = new Map<string, Map<string, Item>>();
  const instance = (id: string) => {
    const items = stores.get(id)!;
    return {
      info: async () => ({ id }),
      search: async () => ({ chunks: [{ item: { key: "refunds.md" }, text: "Refunds take 30 days." }] }),
      items: {
        upload: async (key: string, file: { size: number }) => {
          const item: Item = { id: `item-${key}`, key, file_size: file.size, status: "completed" };
          items.set(item.id, item);
          return item;
        },
        list: async ({ page, per_page }: { page: number; per_page: number }) => ({
          result: [...items.values()].slice((page - 1) * per_page, page * per_page),
        }),
        delete: async (itemId: string) => void items.delete(itemId),
      },
    };
  };
  const ns = {
    get: (id: string) => {
      calls.get.push(id);
      if (!stores.has(id)) throw new Error("AI Search instance not found");
      return instance(id);
    },
    create: async ({ id }: { id: string }) => {
      calls.create.push(id);
      stores.set(id, new Map());
      return instance(id);
    },
    delete: async (id: string) => {
      calls.delete.push(id);
      if (!stores.delete(id)) throw new Error("AI Search instance not found");
    },
  };
  return { calls, ns: ns as unknown as AiSearchNamespace };
}

// ---------- OAuth/MCP test plumbing ----------
const b64url = (b: ArrayBuffer | Uint8Array) => {
  const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = "";
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

export async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

export async function registerClient(clientName = "TestApp"): Promise<string> {
  const res = await SELF.fetch("http://localhost/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: ["http://localhost/cb"], token_endpoint_auth_method: "none" }),
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as any).client_id;
}

export function authorizeUrl(clientId: string, challenge: string, scope = "mail:read mail:write") {
  const p = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://localhost/cb",
    scope,
    state: "s1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: "http://localhost/mcp",
  });
  return `http://localhost/authorize?${p}`;
}

export const getConsent = (url: string, sessionId?: string) =>
  SELF.fetch(url, { headers: sessionId ? { cookie: `hey_session=${sessionId}` } : {}, redirect: "manual" });

export const consentPayload = (html: string) =>
  JSON.parse(html.match(/<script type="application\/json" id="consent">(.*?)<\/script>/s)![1]);

export const pageCookies = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

/** register → consent → approve → token exchange; returns the access token. */
export async function grantToken(scopes: string[], sessionId: string): Promise<string> {
  const clientId = await registerClient();
  const { verifier, challenge } = await pkce();
  const page = await getConsent(authorizeUrl(clientId, challenge), sessionId);
  const payload = consentPayload(await page.text());
  const approve = await SELF.fetch("http://localhost/authorize", {
    method: "POST",
    redirect: "manual",
    headers: { cookie: `hey_session=${sessionId}; ${pageCookies(page)}`, "content-type": "application/x-www-form-urlencoded" },
    body: [`handle=${payload.handle}`, "decision=approve", ...scopes.map((s) => `scope=${s}`)].join("&"),
  });
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const token = await SELF.fetch("http://localhost/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: "http://localhost/cb", client_id: clientId, code_verifier: verifier }),
  });
  return ((await token.json()) as any).access_token;
}

/** A JSON-RPC call to /mcp; parses plain JSON or SSE framing. */
export async function mcpCall(token: string, method: string, params: unknown = {}, id = 1) {
  const res = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost", // SELF.fetch omits it; /mcp requires it (DNS-rebinding check)
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  const data = text.includes("data:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5).trim() : text;
  return { status: res.status, json: data ? JSON.parse(data) : null };
}
