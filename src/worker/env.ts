import type { UserRow, AccountRow } from "./db";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Public origin, e.g. https://mail.example.com. Optional: falls back to the request origin. */
  APP_URL?: string;
  APP_NAME: string;
  SESSION_SECRET?: string;
  /** Cloudflare API token (Zone:Read, Email Routing Settings:Edit, Email Routing Rules:Edit) for automatic domain setup. */
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /** Name of this Worker script (target of the Email Routing catch-all rule). */
  WORKER_NAME?: string;
  /** Resend API key: outbound fallback for custom-domain mailboxes. */
  RESEND_API_KEY?: string;
  /** Cloudflare Email Sending binding (`send_email`), when enabled on the account. */
  EMAIL?: { send(msg: any): Promise<any> };
  /** Workers AI binding — inbound triage (Clef). */
  AI?: Ai;
  /** Scheduled sends as one-shot Workflow instances. */
  TIMERS?: Workflow<import("./timers").TimerParams>;
  /** Web Push VAPID keys. Public = base64url uncompressed P-256; private = JWK `d` (scripts/gen-vapid.mjs). */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  /** Large attachment blobs and stored draft attachments. */
  ATTACHMENTS?: R2Bucket;
}

export type Variables = {
  user: UserRow;
  /** All domain mailboxes the user owns, joined into the auth query and stashed by `requireUser` (see auth.ts). */
  accounts?: AccountRow[];
  /** Primary mailbox: the one `?mailbox=` names, else the user's first domain mailbox. Null when the user has none. */
  account: AccountRow | null;
  /** Mailbox ids in scope for list/count queries: `[id]` for `?mailbox=`, a domain's ids for `?domain=`, all for unified scope. */
  accountIds: string[];
  /** Every domain mailbox id the user owns (ownership checks). Gmail accounts are never in scope. */
  allAccountIds: string[];
};

export type AppEnv = { Bindings: Env; Variables: Variables };
