import { describe, it, expect } from "vitest";
import { ingestParsed } from "../src/worker/ingest";
import { deliverInbound } from "../src/worker/inbound";
import { testEnv, seedUser, seedMailbox, seedThread, seedMessage, seedContact, fakeAi, makeParsed, addr } from "./helpers";
import type { Env } from "../src/worker/env";

const AI_ANSWERS = { answers: { spam: { noul: 0.1 }, priority: { score: 2 }, label: { choice: "updates", probabilities: { updates: 0.9 } } } };

async function setup(opts: { settings?: object; ai?: any } = {}) {
  const user = await seedUser({ settings: opts.settings });
  const mb = await seedMailbox(user.id, { email: "me@example.com" });
  const env = testEnv();
  env.AI = opts.ai === undefined ? fakeAi(() => AI_ANSWERS) : opts.ai;
  // Labels so triage has choices (positions 0-4: support, billing, security_legal, updates, outreach).
  for (const [i, name] of ["Support", "Billing", "Security & legal", "Updates", "Outreach"].entries()) {
    await env.DB.prepare(`INSERT INTO labels (id, user_id, name, description, position, created_at) VALUES (?, ?, ?, '', ?, 1)`).bind(`lbl-${i}`, user.id, name, i).run();
  }
  return { user, mb, env };
}

const thread = async (env: Env, accountId: string, key: string) =>
  env.DB.prepare(`SELECT * FROM threads WHERE account_id = ? AND gmail_thread_id = ?`).bind(accountId, key).first<any>();

describe("ingest triage wiring", () => {
  it("applies spam verdict, label, and importance for a pending sender", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => ({ answers: { spam: { noul: 0.95 }, priority: { score: 0 }, label: { choice: "updates", probabilities: { updates: 0.9 } } } })),
    });
    await ingestParsed(env, mb, [makeParsed({ externalId: "s1", threadId: "t1" })]);
    const th = await thread(env, mb.id, "t1");
    expect(th.bucket).toBe("spam");
    expect(th.spam_score).toBeCloseTo(0.95);
    expect(th.label_id).toBe("lbl-3");
    expect(th.label_source).toBe("auto");
  });

  it("files clean mail in the inbox with importance + label", async () => {
    const { mb, env } = await setup();
    await ingestParsed(env, mb, [makeParsed({ externalId: "s1", threadId: "t1" })]);
    const th = await thread(env, mb.id, "t1");
    expect(th.bucket).toBe("inbox");
    expect(th.important).toBe(1);
    expect(th.important_source).toBe("auto");
    expect(th.label_id).toBe("lbl-3");
  });

  it("does not spam-file when the thread already has a message from me", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => ({ answers: { spam: { noul: 0.99 }, priority: { score: 0 } } })),
    });
    const th = await seedThread(mb.id, { gmail_thread_id: "t1" });
    await seedMessage(mb.id, th.id, { is_from_me: 1 });
    await ingestParsed(env, mb, [makeParsed({ externalId: "s1", threadId: "t1" })]);
    const row = await thread(env, mb.id, "t1");
    expect(row.bucket).toBe("inbox");
  });

  it("skips the AI call entirely for blocked senders and files to spam", async () => {
    let calls = 0;
    const { mb, env } = await setup({
      ai: fakeAi(() => {
        calls++;
        return AI_ANSWERS;
      }),
    });
    await seedContact(mb.id, "spammer@evil.com", "blocked");
    await ingestParsed(env, mb, [makeParsed({ externalId: "s1", threadId: "t1", from: addr("spammer@evil.com") })]);
    expect(calls).toBe(0);
    const th = await thread(env, mb.id, "t1");
    expect(th.bucket).toBe("spam");
  });

  it("AI failure still delivers to the inbox", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => {
        throw new Error("clef exploded");
      }),
    });
    await ingestParsed(env, mb, [makeParsed({ externalId: "s1", threadId: "t1" })]);
    const th = await thread(env, mb.id, "t1");
    expect(th.bucket).toBe("inbox");
    expect(th.spam_score).toBeNull();
  });

  it("never overwrites a user's label or importance choice", async () => {
    const { mb, env } = await setup();
    const th = await seedThread(mb.id, { gmail_thread_id: "t1", label_id: "lbl-0", label_source: "user", important: 0, important_source: "user" });
    await seedMessage(mb.id, th.id);
    await ingestParsed(env, mb, [makeParsed({ externalId: "s2", threadId: "t1" })]);
    const row = await thread(env, mb.id, "t1");
    expect(row.label_id).toBe("lbl-0");
    expect(row.label_source).toBe("user");
    expect(row.important).toBe(0);
  });

  it("keeps the existing label when triage returns none", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => ({ answers: { spam: { noul: 0 }, priority: { score: 0 }, label: { choice: "none", probabilities: { none: 0.9 } } } })),
    });
    await seedThread(mb.id, { gmail_thread_id: "t1", label_id: "lbl-1", label_source: "auto" });
    await ingestParsed(env, mb, [makeParsed({ externalId: "s2", threadId: "t1" })]);
    const row = await thread(env, mb.id, "t1");
    expect(row.label_id).toBe("lbl-1");
  });

  it("a reply from me clears auto-importance and marks recipients allowed", async () => {
    const { mb, env } = await setup();
    const th = await seedThread(mb.id, { gmail_thread_id: "t1", important: 1, important_source: "auto" });
    await seedMessage(mb.id, th.id, { from_email: "them@x.com" });
    await seedContact(mb.id, "them@x.com", "blocked");
    await ingestParsed(env, mb, [makeParsed({ externalId: "s3", threadId: "t1", from: addr("me@example.com"), to: [addr("them@x.com")], isFromMe: true })]);
    const row = await thread(env, mb.id, "t1");
    expect(row.important).toBe(0);
    expect(row.unread).toBe(0);
    const c = await env.DB.prepare(`SELECT screen_status FROM contacts WHERE account_id = ? AND email = 'them@x.com'`).bind(mb.id).first<any>();
    expect(c.screen_status).toBe("allowed");
  });

  it("settings.triage=false means no AI call", async () => {
    let calls = 0;
    const { mb, env } = await setup({
      settings: { triage: false },
      ai: fakeAi(() => {
        calls++;
        return AI_ANSWERS;
      }),
    });
    await ingestParsed(env, mb, [makeParsed({ externalId: "s1", threadId: "t1" })]);
    expect(calls).toBe(0);
    const th = await thread(env, mb.id, "t1");
    expect(th.bucket).toBe("inbox");
  });

  it("blocked inherits owner-wide: a sender blocked on mailbox B lands in spam on mailbox A", async () => {
    const { user, mb, env } = await setup();
    const mb2 = await seedMailbox(user.id, { email: "two@example.com" });
    await seedContact(mb2.id, "spammer@evil.com", "blocked");
    await ingestParsed(env, mb, [makeParsed({ externalId: "s1", threadId: "t1", from: addr("spammer@evil.com") })]);
    const th = await thread(env, mb.id, "t1");
    expect(th.bucket).toBe("spam");
  });

  it("a thread in spam stays in spam unless the sender is allowed", async () => {
    const { mb, env } = await setup({ ai: fakeAi(() => ({ answers: { spam: { noul: 0.1 }, priority: { score: 0 } } })) });
    await seedThread(mb.id, { gmail_thread_id: "t1", bucket: "spam" });
    await ingestParsed(env, mb, [makeParsed({ externalId: "s2", threadId: "t1" })]);
    let row = await thread(env, mb.id, "t1");
    expect(row.bucket).toBe("spam");
    // The first delivery created a pending contact row for this sender; allow it.
    await env.DB.prepare(`UPDATE contacts SET screen_status = 'allowed' WHERE account_id = ? AND email = 'sender@example.com'`).bind(mb.id).run();
    await ingestParsed(env, mb, [makeParsed({ externalId: "s3", threadId: "t1" })]);
    row = await thread(env, mb.id, "t1");
    expect(row.bucket).toBe("inbox");
  });

  it("incoming mail returns an archived thread to the inbox", async () => {
    const { mb, env } = await setup();
    await seedThread(mb.id, { gmail_thread_id: "t1", bucket: "archive" });
    await ingestParsed(env, mb, [makeParsed({ externalId: "s2", threadId: "t1" })]);
    const row = await thread(env, mb.id, "t1");
    expect(row.bucket).toBe("inbox");
  });
});

describe("owner-wide sender decisions", () => {
  it("replying unblocks a sender blocked on another mailbox", async () => {
    const { user, mb, env } = await setup();
    const mb2 = await seedMailbox(user.id, { email: "me2@example.com" });
    await seedContact(mb2.id, "them@x.com", "blocked");
    await env.DB.prepare(`UPDATE contacts SET screened_at = ? WHERE email = 'them@x.com'`).bind(Date.now() - 60_000).run();
    await ingestParsed(env, mb, [makeParsed({ externalId: "r1", threadId: "tr1", from: addr("me@example.com"), to: [addr("them@x.com")], isFromMe: true })]);
    const { senderStatuses } = await import("../src/worker/db");
    const st = await senderStatuses(env.DB, user.id, ["them@x.com"]);
    expect(st.get("them@x.com")).toBe("allowed");
  });
});

describe("inbound spoofing and size limits", () => {
  it("spoofed own address is triaged, not trusted", async () => {
    let calls = 0;
    const { mb, env } = await setup({
      ai: fakeAi(() => {
        calls++;
        return { answers: { spam: { noul: 0.95 }, priority: { score: 0 }, label: { choice: "updates", probabilities: { updates: 0.5 } } } };
      }),
    });
    // Incoming mail claiming to be from one of my own addresses: no allowed pass, normal triage.
    await ingestParsed(env, mb, [makeParsed({ externalId: "spf1", threadId: "tspf1", from: addr("me@example.com", "Me"), subject: "urgent" })]);
    expect(calls).toBe(1);
    const th = await thread(env, mb.id, "tspf1");
    expect(th.bucket).toBe("spam");
    const c = await env.DB.prepare(`SELECT screen_status FROM contacts WHERE email = 'me@example.com'`).first<any>();
    expect(c === null || c.screen_status === "pending").toBe(true);
  });

  it("oversized html keeps text", async () => {
    const { mb, env } = await setup();
    const big = "<p>" + "x".repeat(1_600_000) + "</p>";
    await ingestParsed(env, mb, [makeParsed({ externalId: "big1", threadId: "tbig1", html: big, text: "plain version" })]);
    const m = await env.DB.prepare(`SELECT html_body, text_body FROM messages WHERE gmail_message_id = 'big1'`).first<any>();
    expect(m.html_body).toBe("");
    expect(m.text_body).toBe("plain version");
  });
});
