import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { MIGRATIONS, splitStatements, runMigrations, resetMigrationCache } from "../src/worker/migrations";
import { DEFAULT_LABELS } from "../src/worker/ai/triage";
import type { Env } from "../src/worker/env";

// DB_UPGRADE is a second D1 binding (see vitest.config.ts) that the global test setup never migrates,
// so this file can populate a real 0026 schema and upgrade it through 0028.
const up = () => (env as unknown as { DB_UPGRADE: D1Database }).DB_UPGRADE;
const upEnv = () => ({ DB: up() }) as unknown as Env;

const m27 = MIGRATIONS.find((m) => m.name === "0027_domain_mail.sql")!;
const before27 = MIGRATIONS.filter((m) => MIGRATIONS.indexOf(m) < MIGRATIONS.indexOf(m27));

async function runList(list: typeof MIGRATIONS) {
  await up().prepare(`CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`).run();
  for (const m of list) {
    const stmts = splitStatements(m.sql).map((s) => up().prepare(s));
    stmts.push(up().prepare(`INSERT INTO d1_migrations (name) VALUES (?)`).bind(m.name));
    await up().batch(stmts);
  }
}

/** Drop everything so each test upgrades from scratch. Retries: FK checks force child-before-parent order. */
async function dropAll() {
  const db = up();
  for (let pass = 0; pass < 10; pass++) {
    const objs = await db
      .prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'd1_%' AND name NOT LIKE '\_cf\_%' ESCAPE '\\'`)
      .all<{ type: string; name: string }>();
    if (!objs.results.length) break;
    for (const o of objs.results) {
      const kind = o.type === "index" ? "INDEX" : o.type === "view" ? "VIEW" : o.type === "trigger" ? "TRIGGER" : "TABLE";
      await db.prepare(`DROP ${kind} IF EXISTS "${o.name}"`).run().catch(() => {});
    }
  }
  await db.prepare(`DELETE FROM d1_migrations`).run().catch(() => {});
}

beforeEach(dropAll);

/** A database populated as of 0026, then upgraded by 0027. */
async function populatedUpgrade() {
  const db = up();
  await runList(before27);

  const userId = crypto.randomUUID();
  const accId = crypto.randomUUID();
  const t = Date.now();
  await db
    .prepare(`INSERT INTO users (id, email, name, password_hash, role, disabled, settings_json, created_at, last_login_at) VALUES (?, 'old@example.com', 'Old', 'h', 'owner', 0, '{}', ?, ?)`)
    .bind(userId, t, t)
    .run();
  await db
    .prepare(`INSERT INTO accounts (id, user_id, provider, email, display_name, initial_sync_done, sync_status, signature, cover_art, created_at, scopes) VALUES (?, ?, 'domain', 'me@example.com', 'me', 1, 'idle', '', '', ?, '')`)
    .bind(accId, userId, t)
    .run();

  // One thread per old bucket, seen + unseen variants.
  for (const [i, bucket] of ["imbox", "feed", "paper_trail", "screener", "screened_out", "trash"].entries()) {
    for (const seen of [0, 1]) {
      await db
        .prepare(
          `INSERT INTO threads (id, account_id, gmail_thread_id, subject, snippet, bucket, seen, unread, participants_json, last_from_email, last_from_name, message_count, first_message_at, last_message_at, is_sent_only, created_at, updated_at)
           VALUES (?, ?, ?, 's', 'sn', ?, ?, 1, '[]', 'x@y.z', 'X', 1, ?, ?, 0, ?, ?)`
        )
        .bind(`th-${bucket}-${seen}`, accId, `gt-${bucket}-${seen}`, bucket, seen, t, t + i, t, t)
        .run();
      await db
        .prepare(
          `INSERT INTO messages (id, account_id, thread_id, gmail_message_id, from_email, to_json, cc_json, bcc_json, subject, date, snippet, text_body, html_body, is_from_me, unread, message_id_header, in_reply_to, references_header, list_unsubscribe, gmail_labels_json, has_attachments, trackers_json, size_estimate, created_at)
           VALUES (?, ?, ?, ?, 'x@y.z', '[]', '[]', '[]', 's', ?, 'sn', 'hello keyword body', '', 0, 0, '', '', '', '', '[]', 0, '[]', 0, ?)`
        )
        .bind(`msg-${bucket}-${seen}`, accId, `th-${bucket}-${seen}`, `gm-${bucket}-${seen}`, t, t)
        .run();
    }
  }
  // Old contact statuses.
  for (const st of ["imbox", "feed", "paper_trail", "screened_out", "pending"]) {
    await db
      .prepare(`INSERT INTO contacts (id, account_id, email, screen_status, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(`c-${st}`, accId, `${st}@x.z`, st, t, t)
      .run();
  }

  // Counters/triggers existed before 0027.
  const trig = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all<{ name: string }>();
  expect(trig.results.length).toBeGreaterThan(0);

  resetMigrationCache();
  await runMigrations(upEnv());
  return { userId, accId };
}

describe("migration 0027_domain_mail", () => {
  it("maps old buckets onto the new folders", async () => {
    const { accId } = await populatedUpgrade();
    const rows = await up().prepare(`SELECT id, bucket FROM threads WHERE account_id = ?`).bind(accId).all<{ id: string; bucket: string }>();
    const by = new Map(rows.results.map((r) => [r.id, r.bucket]));
    for (const old of ["imbox", "feed", "paper_trail", "screener"]) expect(by.get(`th-${old}-0`)).toBe("inbox");
    expect(by.get("th-screened_out-0")).toBe("spam");
    expect(by.get("th-trash-0")).toBe("trash");
    expect(new Set(rows.results.map((r) => r.bucket))).toEqual(new Set(["inbox", "spam", "trash"]));
  });

  it("marks spam and trash threads read and remaps contact statuses", async () => {
    const { accId } = await populatedUpgrade();
    // Every seeded thread was unread; only spam/trash get marked read, so old junk doesn't
    // light up a badge. Inbox/archive unread state is already right in prod and stays as stored.
    const th = await up().prepare(`SELECT id, bucket, unread FROM threads WHERE account_id = ?`).bind(accId).all<{ id: string; bucket: string; unread: number }>();
    for (const r of th.results) {
      const junk = r.bucket === "spam" || r.bucket === "trash";
      expect(r.unread, r.id).toBe(junk ? 0 : 1);
    }
    const c = await up().prepare(`SELECT screen_status FROM contacts WHERE account_id = ? ORDER BY email`).bind(accId).all<{ screen_status: string }>();
    expect(c.results.map((r) => r.screen_status).sort()).toEqual(["allowed", "allowed", "allowed", "blocked", "pending"]);
  });

  it("seeds existing users with the default labels", async () => {
    const { userId } = await populatedUpgrade();
    const labels = await up().prepare(`SELECT name, description, position FROM labels WHERE user_id = ? ORDER BY position`).bind(userId).all<any>();
    expect(labels.results.map((l) => l.name)).toEqual(DEFAULT_LABELS.map((l) => l.name));
    expect(labels.results.map((l) => l.description)).toEqual(DEFAULT_LABELS.map((l) => l.description));
  });

  it("drops FTS, counters and dead tables and leaves a working schema", async () => {
    const { accId } = await populatedUpgrade();
    const db = up();
    const trig = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all<{ name: string }>();
    expect(trig.results.map((r) => r.name).filter((n) => n.startsWith("counts_") || n.includes("_fts_"))).toEqual([]);
    for (const tbl of ["counters", "bundles", "api_tokens", "push_notify_log", "thread_labels", "screener_senders",
      "threads_fts", "messages_fts", "attachment_blobs", "oauth_states", "app_secrets", "address_book", "brand_logos"]) {
      expect(await db.prepare(`SELECT name FROM sqlite_master WHERE name = ?`).bind(tbl).first()).toBeNull();
    }
    // Insert / update / delete still work (no stale triggers on threads/messages).
    const tid = crypto.randomUUID();
    const t = Date.now();
    await db
      .prepare(`INSERT INTO threads (id, account_id, gmail_thread_id, subject, snippet, bucket, participants_json, last_from_email, last_from_name, message_count, first_message_at, last_message_at, is_sent_only, created_at, updated_at) VALUES (?, ?, ?, 's', 'sn', 'inbox', '[]', 'x@y.z', 'X', 1, ?, ?, 0, ?, ?)`)
      .bind(tid, accId, `gt-${tid}`, t, t, t, t)
      .run();
    await db
      .prepare(`INSERT INTO messages (id, account_id, thread_id, gmail_message_id, from_email, to_json, cc_json, bcc_json, subject, date, snippet, text_body, html_body, is_from_me, unread, message_id_header, in_reply_to, references_header, list_unsubscribe, has_attachments, trackers_json, created_at)
        VALUES (?, ?, ?, 'gm-new', 'x@y.z', '[]', '[]', '[]', 's', ?, 'sn', 'body', '', 0, 0, '<m@x>', '', '', '', 0, '[]', ?)`)
      .bind(crypto.randomUUID(), accId, tid, t, t)
      .run();
    await db.prepare(`UPDATE threads SET bucket = 'archive' WHERE id = ?`).bind(tid).run();
    await db.prepare(`DELETE FROM threads WHERE id = ?`).bind(tid).run();
  });

  it("is a no-op on an already-migrated database", async () => {
    await populatedUpgrade();
    resetMigrationCache();
    await runMigrations(upEnv()); // second run: nothing pending
    const rows = await up().prepare(`SELECT COUNT(*) AS n FROM labels`).first<{ n: number }>();
    expect(rows!.n).toBe(DEFAULT_LABELS.length);
  });
});

describe("migration 0028_drop_unused_columns", () => {
  it("keeps every row and field, and drops exactly the dead columns", async () => {
    const { accId } = await populatedUpgrade();
    const db = up();
    for (const tbl of ["threads", "messages", "contacts"]) {
      const { n } = (await db.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).first<{ n: number }>())!;
      expect(n, tbl).toBeGreaterThan(0);
    }
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM threads`).first<{ n: number }>()).toEqual({ n: 12 });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>()).toEqual({ n: 12 });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM contacts`).first<{ n: number }>()).toEqual({ n: 5 });
    const th = await db.prepare(`SELECT subject FROM threads WHERE id = 'th-imbox-0'`).first<{ subject: string }>();
    expect(th!.subject).toBe("s");
    const msg = await db.prepare(`SELECT text_body FROM messages WHERE id = 'msg-imbox-0'`).first<{ text_body: string }>();
    expect(msg!.text_body).toBe("hello keyword body");

    const dropped: Record<string, string[]> = {
      accounts: ["provider", "access_token", "refresh_token", "token_expires_at", "history_id", "initial_sync_done", "initial_sync_page_token", "initial_sync_count", "sync_status", "sync_error", "last_synced_at", "cover_art", "avatar_url", "photos_synced_at", "contacts_changed_at", "scopes", "calendar_error", "gmail_watch_expiration", "gmail_watch_resource_id"],
      contacts: ["notes", "avatar_url", "bundled", "message_count"],
      threads: ["custom_subject", "seen", "reply_later", "reply_later_at", "set_aside", "set_aside_at", "bubble_up_at", "bubbled", "merged_into", "note", "trackers_blocked", "bundle_id"],
      messages: ["gmail_labels_json", "size_estimate"],
      attachments: ["r2_key"],
    };
    for (const [tbl, cols] of Object.entries(dropped)) {
      const info = await db.prepare(`SELECT name FROM pragma_table_info('${tbl}')`).all<{ name: string }>();
      const names = new Set(info.results.map((c) => c.name));
      for (const c of cols) expect(names.has(c), `${tbl}.${c}`).toBe(false);
    }
    const acc = await db.prepare(`SELECT email FROM accounts WHERE id = ?`).bind(accId).first<{ email: string }>();
    expect(acc!.email).toBe("me@example.com");
  });
});

describe("fresh schema", () => {
  it("applies all migrations cleanly and has the new columns", async () => {
    resetMigrationCache();
    await runMigrations(upEnv());
    const db = up();
    const cols = await db.prepare(`SELECT name FROM pragma_table_info('threads')`).all<{ name: string }>();
    const names = new Set(cols.results.map((c) => c.name));
    for (const c of ["label_id", "label_source", "important", "important_source", "spam_score"]) expect(names.has(c)).toBe(true);
    expect(await db.prepare(`SELECT name FROM sqlite_master WHERE name = 'draft_attachments'`).first()).not.toBeNull();
  });
});
