import type { TimerParams } from "./timers";
import type { UserRow, AccountRow } from "./db";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Cloudflare API token (Zone:Read, Email Routing Settings:Edit, Email Routing Rules:Edit) for automatic domain setup. */
  CF_API_TOKEN?: string;
  /** Name of this Worker script (target of the Email Routing catch-all rule). */
  WORKER_NAME?: string;
  /** Cloudflare Email Sending binding (`send_email`). */
  EMAIL: { send(msg: any): Promise<any> };
  /** Workers AI binding — inbound triage (Clef). */
  AI: Ai;
  /** Scheduled sends as one-shot Workflow instances. */
  TIMERS: Workflow<TimerParams>;
  /** Web Push VAPID keys. Public = base64url uncompressed P-256; private = JWK `d` (scripts/gen-vapid.mjs). */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  /** Attachment bytes: inbound/sent mail and stored draft attachments. */
  ATTACHMENTS: R2Bucket;
  /** OAuth grants, codes and client registrations for the MCP endpoint. */
  OAUTH_KV: KVNamespace;
  /** AI Search namespace: one instance per domain id, feeding that domain's assistant. */
  KNOWLEDGE: AiSearchNamespace;
}

export type Variables = {
  user: UserRow;
  /** Session row id of this request, stashed by `requireUser`. */
  sessionId: string;
  /** All domain mailboxes the user owns, stashed by `requireUser` (see auth.ts). */
  accounts: AccountRow[];
  /** Mailbox ids in scope for list/count queries: `[id]` for `?mailbox=`, a domain's ids for `?domain=`, all for unified scope. */
  accountIds: string[];
  /** Every mailbox id the user owns (ownership checks). */
  allAccountIds: string[];
};

export type AppEnv = { Bindings: Env; Variables: Variables };
