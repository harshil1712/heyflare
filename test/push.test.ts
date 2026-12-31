import { describe, it, expect, vi, beforeEach } from "vitest";
import { testEnv, seedUser, seedMailbox, makeParsed, addr } from "./helpers";

// buildPushPayload needs real VAPID keys; the encryption itself is not what we're testing.
vi.mock("@block65/webcrypto-web-push", () => ({
  buildPushPayload: async (message: any, sub: any, vapid: any) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, endpoint: sub.endpoint, vapid }),
  }),
}));

const sent: { url: string; body: string }[] = [];

beforeEach(() => {
  sent.length = 0;
  const env = testEnv();
  env.VAPID_PUBLIC_KEY = "test-pub";
  env.VAPID_PRIVATE_KEY = "test-priv";
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    sent.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response("ok", { status: 201 });
  });
});

async function subscription(env: ReturnType<typeof testEnv>, userId: string, endpoint = "https://push.example.com/sub1") {
  const { upsertPushSubscription } = await import("../src/worker/push");
  return upsertPushSubscription(env, userId, { endpoint, keys: { p256dh: "p", auth: "a" } });
}

describe("push notifications", () => {
  it("notifies for a reply landing unread in the inbox, not just new threads", async () => {
    const env = testEnv();
    const user = await seedUser();
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    await subscription(env, user.id);
    const { ingestParsed } = await import("../src/worker/ingest");
    await ingestParsed(env, mb, [makeParsed({ externalId: "r1", threadId: "t1", from: addr("pal@x.com", "Pal"), subject: "chat" })]);
    expect(sent.length).toBe(1);
    const payload = JSON.parse(sent[0].body);
    expect(payload.message.data.title).toBe("Pal");
    expect(payload.message.data.body).toBe("chat · example.com");
    expect(payload.message.data.data.url).toMatch(/^\/t\//);
    const threadId = (await env.DB.prepare(`SELECT id FROM threads WHERE account_id = ?`).bind(mb.id).first<{ id: string }>())!.id;
    // Second message on the same thread still pushes (replies too — no cooldown).
    await ingestParsed(env, mb, [makeParsed({ externalId: "r2", threadId: "t1", from: addr("pal@x.com", "Pal"), subject: "chat" })]);
    expect(sent.length).toBe(2);
    const p2 = JSON.parse(sent[1].body);
    expect(p2.message.data.data.url).toBe(`/t/${threadId}`);
    expect(p2.message.data.badge).toBe(1);
  });

  it("collapses several deliveries into 'N new messages'", async () => {
    const env = testEnv();
    const user = await seedUser();
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    await subscription(env, user.id);
    const { ingestParsed } = await import("../src/worker/ingest");
    await ingestParsed(env, mb, [
      makeParsed({ externalId: "m1", threadId: "t1", from: addr("a@x.com", "A") }),
      makeParsed({ externalId: "m2", threadId: "t2", from: addr("b@x.com", "B") }),
    ]);
    expect(sent.length).toBe(1);
    expect(JSON.parse(sent[0].body).message.data.title).toBe("2 new messages");
  });

  it("no push without subscriptions or when the thread went to spam", async () => {
    const env = testEnv();
    const user = await seedUser();
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    const { seedContact } = await import("./helpers");
    await seedContact(mb.id, "sender@example.com", "blocked");
    const { ingestParsed } = await import("../src/worker/ingest");
    await ingestParsed(env, mb, [makeParsed({ externalId: "m1", threadId: "t1" })]);
    expect(sent.length).toBe(0);
  });

  it("a failed scheduled send pushes 'Couldn't send' to /drafts", async () => {
    const env = testEnv();
    const user = await seedUser();
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    await subscription(env, user.id);
    env.EMAIL = { send: async () => { throw new Error("nope"); } };
    const draftId = crypto.randomUUID();
    const at = Date.now() - 1000;
    await env.DB.prepare(
      `INSERT INTO drafts (id, account_id, to_json, cc_json, bcc_json, subject, body_html, send_at, status, created_at, updated_at) VALUES (?, ?, '[]', '[]', '[]', 'Hi there', 'b', ?, 'scheduled', 1, 1)`
    ).bind(draftId, mb.id, at).run();
    const { sendScheduledDraft } = await import("../src/worker/send");
    await sendScheduledDraft(env, draftId, at);
    expect(sent.length).toBe(1);
    const payload = JSON.parse(sent[0].body);
    expect(payload.message.data.title).toContain("Couldn't send");
    expect(payload.message.data.title).toContain("Hi there");
    expect(payload.message.data.data.url).toBe("/drafts");
  });
});
