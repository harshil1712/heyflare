// Self-applying migrations: the SQL files are bundled as text (wrangler `rules` → Text modules) and applied on first use,
// tracked in wrangler's own `d1_migrations` table so `wrangler d1 migrations apply` stays compatible.
// Add every new migrations/*.sql file here (Workers can't read the directory at runtime).
import type { Env } from "./env";
import m0001 from "../../migrations/0001_init.sql";
import m0002 from "../../migrations/0002_single_owner.sql";
import m0003 from "../../migrations/0003_domains.sql";
import m0004 from "../../migrations/0004_avatars.sql";
import m0005 from "../../migrations/0005_brand_logos.sql";
import m0006 from "../../migrations/0006_address_book.sql";
import m0007 from "../../migrations/0007_bundles.sql";
import m0008 from "../../migrations/0008_two_factor.sql";
import m0009 from "../../migrations/0009_bundle_batches.sql";
import m0010 from "../../migrations/0010_ai.sql";
import m0011 from "../../migrations/0011_calendar.sql";
import m0012 from "../../migrations/0012_calendar_default_view.sql";
import m0013 from "../../migrations/0013_day_covers.sql";
import m0014 from "../../migrations/0014_calendar_views.sql";
import m0015 from "../../migrations/0015_calendar_error.sql";
import m0016 from "../../migrations/0016_login_rate_limit.sql";
import m0017 from "../../migrations/0017_fts5.sql";
import m0018 from "../../migrations/0018_gmail_watch.sql";
import m0019 from "../../migrations/0019_api_tokens.sql";
import m0020 from "../../migrations/0020_web_push.sql";
import m0021 from "../../migrations/0021_r2_retention.sql";
import m0022 from "../../migrations/0022_device_tokens.sql";
import m0023 from "../../migrations/0023_counts.sql";
import m0024 from "../../migrations/0024_counts_backfill.sql";
import m0025 from "../../migrations/0025_remove_non_mail_features.sql";
import m0026 from "../../migrations/0026_drop_sync_log.sql";
import m0027 from "../../migrations/0027_domain_mail.sql";
import m0028 from "../../migrations/0028_drop_unused_columns.sql";
import m0029 from "../../migrations/0029_assistant_instructions.sql";

export const MIGRATIONS: { name: string; sql: string }[] = [
  { name: "0001_init.sql", sql: m0001 },
  { name: "0002_single_owner.sql", sql: m0002 },
  { name: "0003_domains.sql", sql: m0003 },
  { name: "0004_avatars.sql", sql: m0004 },
  { name: "0005_brand_logos.sql", sql: m0005 },
  { name: "0006_address_book.sql", sql: m0006 },
  { name: "0007_bundles.sql", sql: m0007 },
  { name: "0008_two_factor.sql", sql: m0008 },
  { name: "0009_bundle_batches.sql", sql: m0009 },
  { name: "0010_ai.sql", sql: m0010 },
  { name: "0011_calendar.sql", sql: m0011 },
  { name: "0012_calendar_default_view.sql", sql: m0012 },
  { name: "0013_day_covers.sql", sql: m0013 },
  { name: "0014_calendar_views.sql", sql: m0014 },
  { name: "0015_calendar_error.sql", sql: m0015 },
  { name: "0016_login_rate_limit.sql", sql: m0016 },
  { name: "0017_fts5.sql", sql: m0017 },
  { name: "0018_gmail_watch.sql", sql: m0018 },
  { name: "0019_api_tokens.sql", sql: m0019 },
  { name: "0020_web_push.sql", sql: m0020 },
  { name: "0021_r2_retention.sql", sql: m0021 },
  { name: "0022_device_tokens.sql", sql: m0022 },
  { name: "0023_counts.sql", sql: m0023 },
  { name: "0024_counts_backfill.sql", sql: m0024 },
  { name: "0025_remove_non_mail_features.sql", sql: m0025 },
  { name: "0026_drop_sync_log.sql", sql: m0026 },
  { name: "0027_domain_mail.sql", sql: m0027 },
  { name: "0028_drop_unused_columns.sql", sql: m0028 },
  { name: "0029_assistant_instructions.sql", sql: m0029 },
];

const LATEST_MIGRATION = MIGRATIONS[MIGRATIONS.length - 1]!.name;

/** One single-row primary-key read: true when the newest bundled migration is already recorded. */
async function isSchemaCurrent(db: D1Database): Promise<boolean> {
  try {
    const row = await db.prepare(`SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1`).first<{ name: string }>();
    return row?.name === LATEST_MIGRATION;
  } catch {
    return false; // d1_migrations doesn't exist yet (fresh database)
  }
}

/** Split a migration file into statements: full-line comments dropped, split on `;` at end of line.
 *  `CREATE TRIGGER … BEGIN … END;` bodies are kept as a single statement. */
export function splitStatements(sql: string): string[] {
  const lines = sql.split("\n").filter((l) => !/^\s*--/.test(l));
  const out: string[] = [];
  let buf: string[] = [];
  let inTrigger = false;
  for (const line of lines) {
    buf.push(line);
    if (!inTrigger && /\bCREATE\s+TRIGGER\b/i.test(line)) inTrigger = true;
    if (inTrigger) {
      if (/\bEND\s*;\s*$/i.test(line)) {
        out.push(buf.join("\n").trim());
        buf = [];
        inTrigger = false;
      }
      continue;
    }
    if (/;\s*$/.test(line)) {
      out.push(buf.join("\n").trim());
      buf = [];
    }
  }
  const tail = buf.join("\n").trim();
  if (tail.length) out.push(tail);
  return out.filter((s) => s.length > 0);
}

let ready: Promise<void> | null = null;

/** Clear the per-isolate migration cache (needed when Vitest resets isolated D1 storage between tests). */
export function resetMigrationCache() {
  ready = null;
}

/** Apply pending migrations once per isolate. A cold isolate on an up-to-date database costs one single-row read. */
export function ensureMigrations(env: Env): Promise<void> {
  if (!ready) {
    ready = runMigrations(env).catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

/** Uncached apply — used by tests so each isolate / storage snapshot gets a real schema. */
export async function runMigrations(env: Env) {
  const db = env.DB;
  if (await isSchemaCurrent(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`).run();
  const rows = await db.prepare(`SELECT name FROM d1_migrations`).all<{ name: string }>();
  const applied = new Set(rows.results.map((r) => r.name));
  const pending = MIGRATIONS.filter((m) => !applied.has(m.name));
  for (const m of pending) {
    const stmts = splitStatements(m.sql).map((s) => db.prepare(s));
    stmts.push(db.prepare(`INSERT INTO d1_migrations (name) VALUES (?)`).bind(m.name));
    await db.batch(stmts);
    console.log(JSON.stringify({ src: "sync", account_id: null, level: "info", message: `Applied migration ${m.name}` }));
  }
}
