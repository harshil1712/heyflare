import { describe, it, expect } from "vitest";
import worker from "../src/worker/index";
import { processScheduledSends } from "../src/worker/send";
import { testEnv, seedUser, seedMailbox, seedThread } from "./helpers";

describe("cron dispatch", () => {
  it("runs both jobs even when scheduled sends throw", async () => {
    const env = testEnv();
    const user = await seedUser({ settings: { deleteAfterDays: 7 } });
    const mb = await seedMailbox(user.id);
    const old = Date.now() - 30 * 86_400_000;
    await seedThread(mb.id, { bucket: "trash", updated_at: old });
    // Make every drafts query fail: processScheduledSends must not stop the retention sweep.
    const real = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((q: string) => {
      if (q.includes("drafts")) throw new Error("d1 down");
      return real(q);
    }) as typeof env.DB.prepare;
    try {
      let done!: Promise<unknown>;
      worker.scheduled({} as ScheduledEvent, env, { waitUntil: (p: Promise<unknown>) => (done = p) } as unknown as ExecutionContext);
      await done;
    } finally {
      env.DB.prepare = real;
    }
    // Retention still ran: the old trash thread is gone.
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM threads WHERE bucket = 'trash'`).first<{ n: number }>()).toEqual({ n: 0 });
  });
});

describe("retention sweep", () => {
  it("deletes old trash/spam", async () => {
    const { sweepRetention } = await import("../src/worker/blobs");
    const user = await seedUser({ settings: { deleteAfterDays: 7 } });
    const mb = await seedMailbox(user.id);
    const old = Date.now() - 30 * 86_400_000;
    for (let i = 0; i < 10; i++) await seedThread(mb.id, { bucket: i % 2 ? "trash" : "spam", updated_at: old });
    await sweepRetention(testEnv());
    const left = await testEnv().DB.prepare(`SELECT COUNT(*) AS n FROM threads WHERE bucket IN ('trash','spam')`).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it("does nothing when deleteAfterDays is unset", async () => {
    const { sweepRetention } = await import("../src/worker/blobs");
    const user = await seedUser();
    const mb = await seedMailbox(user.id);
    await seedThread(mb.id, { bucket: "trash", last_message_at: 1 });
    await sweepRetention(testEnv());
    const left = await testEnv().DB.prepare(`SELECT COUNT(*) AS n FROM threads WHERE bucket = 'trash'`).first<{ n: number }>();
    expect(left!.n).toBe(1);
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
    await processScheduledSends(env);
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
