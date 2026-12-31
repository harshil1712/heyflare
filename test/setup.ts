import { beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { resetMigrationCache, runMigrations } from "../src/worker/migrations";
import type { Env } from "../src/worker/env";

/** Every base table that survives migration 0027, wiped between tests
 *  (isolated storage is per file, not per test). Delete triggers keep the fts indexes in sync. */
const TABLES = [
  "attachment_blobs",
  "attachments",
  "draft_attachments",
  "drafts",
  "messages",
  "threads",
  "contacts",
  "push_subscriptions",
  "sessions",
  "oauth_states",
  "login_rate_limits",
  "accounts",
  "domains",
  "labels",
  "address_book",
  "brand_logos",
  "users",
];

beforeEach(async () => {
  (env as unknown as Env).AI = undefined;
  resetMigrationCache();
  await runMigrations(env as any);
  const db = (env as unknown as Env).DB;
  await db.batch(TABLES.map((t) => db.prepare(`DELETE FROM "${t}"`)));
});
