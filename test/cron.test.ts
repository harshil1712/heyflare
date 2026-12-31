import { describe, it, expect, vi } from "vitest";
import { runCron, cronSubsystems } from "../src/worker/index";
import { processScheduledSends } from "../src/worker/send";
import { testEnv, seedUser, seedMailbox, seedThread } from "./helpers";

describe("cron dispatch", () => {
  it("runs scheduled-send backstop and retention", async () => {
    const calls: string[] = [];
    await runCron(testEnv(), {
      scheduledSends: async () => void calls.push("sends"),
      retention: async () => void calls.push("retention"),
    });
    expect(calls).toEqual(["sends", "retention"]);
  });

  it("keeps going when a subsystem throws", async () => {
    const calls: string[] = [];
    await runCron(testEnv(), {
      scheduledSends: async () => {
        throw new Error("boom");
      },
      retention: async () => void calls.push("retention"),
    });
    expect(calls).toEqual(["retention"]);
  });
});

describe("retention sweep", () => {
  it("loops until old trash/spam is gone (not just one page per day)", async () => {
    const { sweepRetention } = await import("../src/worker/blobs");
    const user = await seedUser({ settings: { deleteAfterDays: 7 } });
    const mb = await seedMailbox(user.id);
    const old = Date.now() - 30 * 86_400_000;
    for (let i = 0; i < 220; i++) await seedThread(mb.id, { bucket: i % 2 ? "trash" : "spam", updated_at: old });
    const r = await sweepRetention(testEnv());
    expect(r.deletedThreads).toBe(220);
    const left = await testEnv().DB.prepare(`SELECT COUNT(*) AS n FROM threads WHERE bucket IN ('trash','spam')`).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it("does nothing when deleteAfterDays is unset", async () => {
    const { sweepRetention } = await import("../src/worker/blobs");
    const user = await seedUser();
    const mb = await seedMailbox(user.id);
    await seedThread(mb.id, { bucket: "trash", last_message_at: 1 });
    const r = await sweepRetention(testEnv());
    expect(r.deletedThreads).toBe(0);
  });
});

describe("scheduled-send backstop", () => {
  it("sends due drafts for domain mailboxes only", async () => {
    const env = testEnv();
    const sent: string[] = [];
    env.EMAIL = { send: async (m: any) => (sent.push(m.subject), { messageId: "p@x" }) };
    const user = await seedUser();
    const mb = await seedMailbox(user.id);
    const gmail = await seedMailbox(user.id, { provider: "gmail", email: "g@gmail.com" });
    const due = Date.now() - 1000;
    for (const [id, acc, status] of [["d1", mb.id, "scheduled"], ["d2", gmail.id, "scheduled"], ["d3", mb.id, "scheduled"]] as const) {
      await env.DB.prepare(
        `INSERT INTO drafts (id, account_id, to_json, cc_json, bcc_json, subject, body_html, send_at, status, created_at, updated_at) VALUES (?, ?, '["a@b.c"]', '[]', '[]', ?, 'b', ?, ?, 1, 1)`
      ).bind(id, acc, `subj-${id}`, id === "d3" ? due + 999_999_999 : due, status).run();
    }
    const n = await processScheduledSends(env);
    expect(n).toBe(1);
    expect(sent).toEqual(["subj-d1"]);
  });
});

describe("crash recovery and retention aging", () => {
  it("stale sending drafts become failed", async () => {
    const env = testEnv();
    const user = await seedUser();
    const mb = await seedMailbox(user.id);
    const draftId = crypto.randomUUID();
    const old = Date.now() - 2 * 3_600_000;
    await env.DB.prepare(`INSERT INTO drafts (id, account_id, to_json, cc_json, bcc_json, subject, body_html, status, created_at, updated_at) VALUES (?, ?, '[]', '[]', '[]', 'x', 'b', 'sending', ?, ?)`).bind(draftId, mb.id, old, old).run();
    await processScheduledSends(env);
    const row = await env.DB.prepare(`SELECT status, error FROM drafts WHERE id = ?`).bind(draftId).first<any>();
    expect(row.status).toBe("failed");
    expect(row.error).toContain("interrupted");
  });

  it("retention uses time moved to trash", async () => {
    const { sweepRetention } = await import("../src/worker/blobs");
    const user = await seedUser({ settings: { deleteAfterDays: 30 } });
    const mb = await seedMailbox(user.id);
    const env = testEnv();
    const old = Date.now() - 40 * 86_400_000;
    // Moved to trash 40 days ago -> deleted even if its last message is recent.
    const gone = await seedThread(mb.id, { bucket: "trash", updated_at: old, last_message_at: Date.now() });
    // Last message 40 days old but only just moved to trash -> kept.
    const kept = await seedThread(mb.id, { bucket: "trash", last_message_at: old, updated_at: Date.now() });
    await sweepRetention(env);
    expect(await env.DB.prepare(`SELECT id FROM threads WHERE id = ?`).bind(gone.id).first()).toBeNull();
    expect(await env.DB.prepare(`SELECT id FROM threads WHERE id = ?`).bind(kept.id).first()).not.toBeNull();
  });
});
