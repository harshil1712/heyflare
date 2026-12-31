import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, seedThread, seedMessage, seedContact, insertSession, api } from "./helpers";

async function setup() {
  const user = await seedUser();
  const sid = await insertSession(user.id);
  const mb = await seedMailbox(user.id, { email: "me@example.com" });
  const db = testEnv().DB;
  return { user, sid, mb, db };
}

const act = (sid: string, body: object) => api(sid, "/threads/actions", { method: "POST", body: JSON.stringify(body) });

describe("POST /threads/actions", () => {
  it("moves, reads and unreads", async () => {
    const { sid, mb, db } = await setup();
    const a = await seedThread(mb.id, { unread: 1 });
    const b = await seedThread(mb.id, { unread: 1 });
    let r = await act(sid, { ids: [a.id, b.id], action: "read" });
    expect((await r.json<any>()).count).toBe(2);
    expect((await db.prepare(`SELECT unread FROM threads WHERE id = ?`).bind(a.id).first<{ unread: number }>())!.unread).toBe(0);
    r = await act(sid, { ids: [a.id], action: "unread" });
    expect((await r.json<any>()).count).toBe(1);
    r = await act(sid, { ids: [a.id, b.id], action: "move", folder: "archive" });
    expect((await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(b.id).first<{ bucket: string }>())!.bucket).toBe("archive");
  });

  it("deletes permanently only from trash or spam", async () => {
    const { sid, mb, db } = await setup();
    const inInbox = await seedThread(mb.id, { bucket: "inbox" });
    const inTrash = await seedThread(mb.id, { bucket: "trash" });
    const inSpam = await seedThread(mb.id, { bucket: "spam" });
    const r = await act(sid, { ids: [inInbox.id, inTrash.id, inSpam.id], action: "delete" });
    expect((await r.json<any>()).count).toBe(2);
    expect(await db.prepare(`SELECT id FROM threads WHERE id = ?`).bind(inInbox.id).first()).not.toBeNull();
    expect(await db.prepare(`SELECT id FROM threads WHERE id = ?`).bind(inTrash.id).first()).toBeNull();
    expect(await db.prepare(`SELECT id FROM threads WHERE id = ?`).bind(inSpam.id).first()).toBeNull();
  });

  it("spam blocks the sender owner-wide and moves all their threads to spam", async () => {
    const { user, sid, mb, db } = await setup();
    const mb2 = await seedMailbox(user.id, { email: "two@example.com" });
    const t1 = await seedThread(mb.id, { last_from_email: "spammer@evil.com" });
    await seedMessage(mb.id, t1.id, { from_email: "spammer@evil.com" });
    // Same sender's threads on the other mailbox, in inbox and archive.
    const t2 = await seedThread(mb2.id, { last_from_email: "spammer@evil.com" });
    await seedMessage(mb2.id, t2.id, { from_email: "spammer@evil.com" });
    const t3 = await seedThread(mb2.id, { bucket: "archive", last_from_email: "spammer@evil.com" });
    await seedMessage(mb2.id, t3.id, { from_email: "spammer@evil.com" });
    const other = await seedThread(mb2.id, { last_from_email: "innocent@x.com" });
    await seedMessage(mb2.id, other.id, { from_email: "innocent@x.com" });
    // The sender already has a row on the other mailbox — it must be updated in place.
    await seedContact(mb2.id, "spammer@evil.com");

    const r = await act(sid, { ids: [t1.id], action: "spam" });
    expect((await r.json<any>()).count).toBe(1);

    const { senderStatuses } = await import("../src/worker/db");
    expect((await senderStatuses(db, user.id, ["spammer@evil.com"])).get("spammer@evil.com")).toBe("blocked");
    for (const id of [t1.id, t2.id, t3.id]) {
      expect((await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(id).first<{ bucket: string }>())!.bucket).toBe("spam");
    }
    expect((await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(other.id).first<{ bucket: string }>())!.bucket).toBe("inbox");

    // Undo: not_spam allows the sender everywhere and brings their spam threads back.
    const undo = await act(sid, { ids: [t1.id], action: "not_spam" });
    expect((await undo.json<any>()).count).toBe(1);
    expect((await senderStatuses(db, user.id, ["spammer@evil.com"])).get("spammer@evil.com")).toBe("allowed");
    for (const id of [t1.id, t2.id, t3.id]) {
      expect((await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(id).first<{ bucket: string }>())!.bucket).toBe("inbox");
    }
  });

  it("multi-party threads: the latest incoming sender is decided, threads I replied to stay", async () => {
    const { sid, mb, db } = await setup();
    // t1 is a group thread — the last incoming message is bob's, so bob is the decided sender.
    const t1 = await seedThread(mb.id, { last_from_email: "bob@x.com" });
    await seedMessage(mb.id, t1.id, { from_email: "alice@x.com", date: 1000 });
    await seedMessage(mb.id, t1.id, { from_email: "bob@x.com", date: 2000 });
    // bob's solo thread in the inbox fans out to spam…
    const t2 = await seedThread(mb.id, { last_from_email: "bob@x.com" });
    await seedMessage(mb.id, t2.id, { from_email: "bob@x.com" });
    // …but a thread bob wrote to that I already answered stays put.
    const t3 = await seedThread(mb.id, { last_from_email: "me@example.com" });
    await seedMessage(mb.id, t3.id, { from_email: "bob@x.com", date: 1000 });
    await seedMessage(mb.id, t3.id, { from_email: "me@example.com", is_from_me: 1, date: 2000 });

    await act(sid, { ids: [t1.id], action: "spam" });
    const bucket = async (id: string) => (await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(id).first<{ bucket: string }>())!.bucket;
    expect(await bucket(t1.id)).toBe("spam");
    expect(await bucket(t2.id)).toBe("spam");
    expect(await bucket(t3.id)).toBe("inbox");
    // And the decision landed on bob, not alice.
    const c = await db.prepare(`SELECT email, screen_status FROM contacts WHERE account_id = ?`).bind(mb.id).all<{ email: string; screen_status: string }>();
    expect(c.results).toEqual([{ email: "bob@x.com", screen_status: "blocked" }]);
  });

  it("moving to spam is a plain move — no sender decision", async () => {
    const { sid, mb, db } = await setup();
    const th = await seedThread(mb.id, { last_from_email: "spammer@evil.com" });
    await seedMessage(mb.id, th.id, { from_email: "spammer@evil.com" });
    const r = await act(sid, { ids: [th.id], action: "move", folder: "spam" });
    expect((await r.json<any>()).count).toBe(1);
    expect((await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(th.id).first<{ bucket: string }>())!.bucket).toBe("spam");
    const c = await db.prepare(`SELECT screen_status FROM contacts WHERE email = 'spammer@evil.com'`).all<any>();
    expect(c.results.length).toBe(0);
    // Undo: a plain move back to the inbox, sender still undecided.
    await act(sid, { ids: [th.id], action: "move", folder: "inbox" });
    expect((await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(th.id).first<{ bucket: string }>())!.bucket).toBe("inbox");
  });

  it("never blocks one of the owner's own addresses", async () => {
    const { user, sid, mb, db } = await setup();
    const mb2 = await seedMailbox(user.id, { email: "self@example.com" });
    const th = await seedThread(mb.id, { last_from_email: "self@example.com" });
    await seedMessage(mb.id, th.id, { from_email: "self@example.com" });
    await act(sid, { ids: [th.id], action: "spam" });
    // No sender decision is written for one of the owner's own addresses — the thread just moves.
    const c = await db.prepare(`SELECT screen_status FROM contacts WHERE email = 'self@example.com'`).all<any>();
    expect(c.results.length).toBe(0);
    expect((await db.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(th.id).first<{ bucket: string }>())!.bucket).toBe("spam");
  });

  it("labels and marks important with user source", async () => {
    const { user, sid, mb, db } = await setup();
    const lid = crypto.randomUUID();
    await db.prepare(`INSERT INTO labels (id, user_id, name, description, position, created_at) VALUES (?, ?, 'Work', '', 0, 1)`).bind(lid, user.id).run();
    const th = await seedThread(mb.id);
    let r = await act(sid, { ids: [th.id], action: "label", label_id: lid });
    expect((await r.json<any>()).count).toBe(1);
    let row = await db.prepare(`SELECT label_id, label_source FROM threads WHERE id = ?`).bind(th.id).first<any>();
    expect(row.label_id).toBe(lid);
    expect(row.label_source).toBe("user");
    r = await act(sid, { ids: [th.id], action: "important", on: true });
    row = await db.prepare(`SELECT important, important_source FROM threads WHERE id = ?`).bind(th.id).first<any>();
    expect(row.important).toBe(1);
    expect(row.important_source).toBe("user");
    // Unknown label → 404, clear → null.
    expect((await act(sid, { ids: [th.id], action: "label", label_id: crypto.randomUUID() })).status).toBe(404);
    await act(sid, { ids: [th.id], action: "label", label_id: null });
    row = await db.prepare(`SELECT label_id FROM threads WHERE id = ?`).bind(th.id).first<any>();
    expect(row.label_id).toBeNull();
  });

  it("rejects bad input and foreign threads", async () => {
    const { sid, mb } = await setup();
    const th = await seedThread(mb.id);
    expect((await act(sid, { ids: [], action: "read" })).status).toBe(400);
    expect((await act(sid, { ids: [th.id], action: "move", folder: "nowhere" })).status).toBe(400);
    const other = await seedUser();
    const sid2 = await insertSession(other.id);
    expect((await (await act(sid2, { ids: [th.id], action: "read" })).json<any>()).count).toBe(0);
  });
});

describe("bound-parameter bound", () => {
  it("200-id action binds at most 100 params", async () => {
    const { sid, mb, db } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) ids.push((await seedThread(mb.id, { unread: 1 })).id);
    // Spy on every prepared statement: no query may bind more than 100 '?' (D1 production limit).
    const env = testEnv();
    const real = env.DB.prepare.bind(env.DB);
    const statements: string[] = [];
    env.DB.prepare = ((query: string) => {
      statements.push(query);
      return real(query);
    }) as typeof env.DB.prepare;
    const r = await act(sid, { ids, action: "move", folder: "archive" });
    expect(r.status).toBe(200);
    expect((await r.json<any>()).count).toBe(200);
    for (const q of statements) expect((q.match(/\?/g) ?? []).length).toBeLessThanOrEqual(100);
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM threads WHERE account_id = ? AND bucket = 'archive'`).bind(mb.id).first<{ n: number }>();
    expect(n!.n).toBe(200);
  });
});
