import { beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { resetMigrationCache, runMigrations } from "../src/worker/migrations";
import type { Env } from "../src/worker/env";
import { fakeKnowledge } from "./helpers";

/** Every base table that survives migration 0028, wiped between tests
 *  (isolated storage is per file, not per test). */
const TABLES = [
  "attachments",
  "draft_attachments",
  "drafts",
  "messages",
  "threads",
  "contacts",
  "push_subscriptions",
  "sessions",
  "login_rate_limits",
  "accounts",
  "domains",
  "labels",
  "users",
];

beforeEach(async () => {
  // AI is a required binding but tests default to "no model" — triage failures degrade to untriaged.
  (env as unknown as { AI: unknown }).AI = undefined;
  // AI Search defaults to a fresh fake; a test needing its own calls/instance replaces it.
  (env as unknown as { KNOWLEDGE: unknown }).KNOWLEDGE = fakeKnowledge().ns;
  // OAuth grants/clients outlive a test only through KV — wipe them.
  for (const key of (await env.OAUTH_KV.list()).keys) await env.OAUTH_KV.delete(key.name);
  resetMigrationCache();
  await runMigrations(env as any);
  const db = (env as unknown as Env).DB;
  await db.batch(TABLES.map((t) => db.prepare(`DELETE FROM "${t}"`)));
});
