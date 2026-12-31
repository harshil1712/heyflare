import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, seedThread, seedMessage, seedContact, fakeAi, makeParsed, addr, receive, recordSentThread } from "./helpers";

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

const thread = async (env: ReturnType<typeof testEnv>, id: string) => env.DB.prepare(`SELECT * FROM threads WHERE id = ?`).bind(id).first<any>();

/** Seed a thread + message the inbound parser can thread onto via In-Reply-To. */
async function seededThread(env: ReturnType<typeof testEnv>, mbId: string, opts: Parameters<typeof seedThread>[1] = {}, header = "<seed1@x>") {
  const th = await seedThread(mbId, opts);
  await seedMessage(mbId, th.id, { message_id_header: header });
  return { th, header };
}

describe("ingest triage wiring", () => {
  it("applies spam verdict, label, and importance for a pending sender", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => ({ answers: { spam: { noul: 0.95 }, priority: { score: 0 }, label: { choice: "updates", probabilities: { updates: 0.9 } } } })),
    });
    const th = (await receive(env, mb, makeParsed()))!;
    expect(th.bucket).toBe("spam");
    expect(th.spam_score).toBeCloseTo(0.95);
    expect(th.label_id).toBe("lbl-3");
    expect(th.label_source).toBe("auto");
  });

  it("files clean mail in the inbox with importance + label", async () => {
    const { mb, env } = await setup();
    const th = (await receive(env, mb, makeParsed()))!;
    expect(th.bucket).toBe("inbox");
    expect(th.important).toBe(1);
    expect(th.important_source).toBe("auto");
    expect(th.label_id).toBe("lbl-3");
    // New threads carry their own row id as gmail_thread_id.
    expect(th.gmail_thread_id).toBe(th.id);
  });

  it("does not spam-file when the thread already has a message from me", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => ({ answers: { spam: { noul: 0.99 }, priority: { score: 0 } } })),
    });
    const th = await seedThread(mb.id);
    await seedMessage(mb.id, th.id, { is_from_me: 1, message_id_header: "<mine@x>" });
    const row = (await receive(env, mb, makeParsed({ inReplyTo: "<mine@x>" })))!;
    expect(row.id).toBe(th.id);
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
    const th = (await receive(env, mb, makeParsed({ from: addr("spammer@evil.com") })))!;
    expect(calls).toBe(0);
    expect(th.bucket).toBe("spam");
  });

  it("labels mail from an allowed sender but never files it as spam", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => ({ answers: { spam: { noul: 0.99 }, priority: { score: 0 }, label: { choice: "updates", probabilities: { updates: 0.9 } } } })),
    });
    await seedContact(mb.id, "sender@example.com", "allowed");
    const th = (await receive(env, mb, makeParsed({})))!;
    expect(th.bucket).toBe("inbox");
    expect(th.label_id).toBe("lbl-3");
  });

  it("late mail joins the thread without replacing the newest preview", async () => {
    const { mb, env } = await setup();
    const first = (await receive(env, mb, makeParsed({ messageId: "<new@x>", text: "newest", date: 2000 })))!;
    const late = (await receive(env, mb, makeParsed({ inReplyTo: "<new@x>", text: "older", date: 1000 })))!;
    expect(late).toMatchObject({ id: first.id, snippet: "newest", message_count: 2, first_message_at: 1000, last_message_at: 2000 });
  });

  it("AI failure still delivers to the inbox", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => {
        throw new Error("clef exploded");
      }),
    });
    const th = (await receive(env, mb, makeParsed()))!;
    expect(th.bucket).toBe("inbox");
    expect(th.spam_score).toBeNull();
  });

  it("never overwrites a user's label or importance choice", async () => {
    const { mb, env } = await setup();
    const { th } = await seededThread(env, mb.id, { label_id: "lbl-0", label_source: "user", important: 0, important_source: "user" });
    const row = (await receive(env, mb, makeParsed({ inReplyTo: "<seed1@x>" })))!;
    expect(row.label_id).toBe("lbl-0");
    expect(row.label_source).toBe("user");
    expect(row.important).toBe(0);
  });

  it("keeps the existing label when triage returns none", async () => {
    const { mb, env } = await setup({
      ai: fakeAi(() => ({ answers: { spam: { noul: 0 }, priority: { score: 0 }, label: { choice: "none", probabilities: { none: 0.9 } } } })),
    });
    const { th } = await seededThread(env, mb.id, { label_id: "lbl-1", label_source: "auto" });
    const row = (await receive(env, mb, makeParsed({ inReplyTo: "<seed1@x>" })))!;
    expect(row.label_id).toBe("lbl-1");
  });

  it("a reply from me clears auto-importance and marks recipients allowed", async () => {
    const { mb, env } = await setup();
    const th = await seedThread(mb.id, { important: 1, important_source: "auto" });
    await seedMessage(mb.id, th.id, { from_email: "them@x.com" });
    await seedContact(mb.id, "them@x.com", "blocked");
    const row = await recordSentThread(env, mb, makeParsed({ from: addr("me@example.com"), to: [addr("them@x.com")] }), th.id);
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
    const th = (await receive(env, mb, makeParsed()))!;
    expect(calls).toBe(0);
    expect(th.bucket).toBe("inbox");
  });

  it("blocked inherits owner-wide: a sender blocked on mailbox B lands in spam on mailbox A", async () => {
    const { user, mb, env } = await setup();
    const mb2 = await seedMailbox(user.id, { email: "two@example.com" });
    await seedContact(mb2.id, "spammer@evil.com", "blocked");
    const th = (await receive(env, mb, makeParsed({ from: addr("spammer@evil.com") })))!;
    expect(th.bucket).toBe("spam");
  });

  it("a thread in spam stays in spam unless the sender is allowed", async () => {
    const { mb, env } = await setup({ ai: fakeAi(() => ({ answers: { spam: { noul: 0.1 }, priority: { score: 0 } } })) });
    const { th } = await seededThread(env, mb.id, { bucket: "spam" });
    let row = (await receive(env, mb, makeParsed({ inReplyTo: "<seed1@x>" })))!;
    expect(row.bucket).toBe("spam");
    // Allow the sender and the next message pulls the thread back.
    await env.DB.prepare(`UPDATE contacts SET screen_status = 'allowed' WHERE email = 'sender@example.com'`).run();
    row = (await receive(env, mb, makeParsed({ inReplyTo: "<seed1@x>" })))!;
    expect(row.bucket).toBe("inbox");
  });

  it("incoming mail returns an archived thread to the inbox", async () => {
    const { mb, env } = await setup();
    await seededThread(env, mb.id, { bucket: "archive" });
    const row = (await receive(env, mb, makeParsed({ inReplyTo: "<seed1@x>" })))!;
    expect(row.bucket).toBe("inbox");
  });
});

describe("dedupe and all-or-nothing store", () => {
  it("a retry after a store failure stores the message once", async () => {
    const { mb, env } = await setup();
    const parsed = makeParsed({ messageId: "<once@x>" });
    const real = env.DB.batch.bind(env.DB);
    env.DB.batch = (() => Promise.reject(new Error("d1 down"))) as typeof env.DB.batch;
    await expect(receive(env, mb, parsed)).rejects.toThrow("d1 down");
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>()).toEqual({ n: 0 });
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM threads`).first<{ n: number }>()).toEqual({ n: 0 });
    env.DB.batch = real;
    const th = await receive(env, mb, parsed);
    expect(th).not.toBeNull();
    // The retry dedupes on Message-ID: a second receive is a no-op.
    expect(await receive(env, mb, parsed)).toBeNull();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>()).toEqual({ n: 1 });
  });
});

describe("owner-wide sender decisions", () => {
  it("replying unblocks a sender blocked on another mailbox", async () => {
    const { user, mb, env } = await setup();
    const mb2 = await seedMailbox(user.id, { email: "me2@example.com" });
    await seedContact(mb2.id, "them@x.com", "blocked");
    await env.DB.prepare(`UPDATE contacts SET screened_at = ? WHERE email = 'them@x.com'`).bind(Date.now() - 60_000).run();
    await recordSentThread(env, mb, makeParsed({ from: addr("me@example.com"), to: [addr("them@x.com")] }), null);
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
    const th = (await receive(env, mb, makeParsed({ from: addr("me@example.com", "Me"), subject: "urgent" })))!;
    expect(calls).toBe(1);
    expect(th.bucket).toBe("spam");
    const c = await env.DB.prepare(`SELECT screen_status FROM contacts WHERE email = 'me@example.com'`).first<any>();
    expect(c === null || c.screen_status === "pending").toBe(true);
  });

  it("700k chars of multibyte html stores within the D1 row limit", async () => {
    const { mb, env } = await setup();
    const big = "<p>" + "あ".repeat(700_000) + "</p>";
    await receive(env, mb, makeParsed({ html: big, text: "" }));
    const m = await env.DB.prepare(`SELECT html_body, text_body FROM messages`).first<any>();
    // MAX_HTML chars × ≤3 bytes/char must fit a 2 MB D1 row.
    expect(m.html_body.length).toBeLessThanOrEqual(500 * 1024 + 200);
    // Text was derived from the full html before truncation.
    expect(m.text_body.length).toBe(100_000);
  });
});

describe("concurrent delivery", () => {
  it("an inbound reply to a Cloudflare-adopted Message-ID joins the sent thread", async () => {
    const { mb, env } = await setup();
    // send.ts stores the sent copy under the Message-ID Cloudflare reported back.
    const sent = await recordSentThread(
      env,
      mb,
      makeParsed({
        messageId: "<cf-abc123@email.cloudflare.net>",
        from: { email: "me@example.com", name: "Me" },
        to: [{ email: "them@x.com", name: "" }],
      }),
      null
    );
    const inbound = await receive(
      env,
      mb,
      makeParsed({ messageId: "<reply-1@x>", from: addr("them@x.com"), inReplyTo: "<cf-abc123@email.cloudflare.net>" })
    );
    expect(sent).not.toBeNull();
    expect(inbound!.id).toBe(sent!.id);
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?`).bind(sent!.id).first<{ n: number }>();
    expect(n!.n).toBe(2);
  });

  it("two concurrent receiveMessage calls for one Message-ID leave one thread and one message", async () => {
    const { mb, env } = await setup();
    const parsed = makeParsed({ messageId: "<race@x>" });
    const results = await Promise.allSettled([receive(env, mb, parsed), receive(env, mb, parsed)]);
    // One wins; the loser either dedupes (null) or loses the UNIQUE(account_id, gmail_message_id)
    // race — one may throw, but never double-stores.
    expect(results.some((r) => r.status === "fulfilled" && (r as PromiseFulfilledResult<unknown>).value !== null)).toBe(true);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM threads`).first<{ n: number }>()).toEqual({ n: 1 });
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>()).toEqual({ n: 1 });
  });
});
