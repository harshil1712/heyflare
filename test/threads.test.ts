import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, seedDomain, seedThread, seedMessage, seedContact, insertSession, api } from "./helpers";

async function userWithMailbox(opts: { mailboxes?: number } = {}) {
  const user = await seedUser();
  const sid = await insertSession(user.id);
  const mb = await seedMailbox(user.id, { email: "me@example.com" });
  return { user, sid, mb };
}

describe("GET /threads", () => {
  it("lists inbox threads newest-first with keyset paging, equal timestamps included", async () => {
    const { sid, mb } = await userWithMailbox();
    const t = 1_700_000_000_000;
    // 60 threads all sharing the same timestamp — paging must still visit every one.
    for (let i = 0; i < 60; i++) await seedThread(mb.id, { subject: `T${i}`, last_message_at: t });
    const p1 = await (await api(sid, `/threads?folder=inbox`)).json<any>();
    expect(p1.threads.length).toBe(50);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = await (await api(sid, `/threads?folder=inbox&cursor=${encodeURIComponent(p1.next_cursor)}`)).json<any>();
    expect(p2.threads.length).toBe(10);
    expect(p2.next_cursor).toBeNull();
    const ids = new Set([...p1.threads, ...p2.threads].map((x: any) => x.id));
    expect(ids.size).toBe(60);
  });

  it("pins important threads separately on the first inbox page only", async () => {
    const { sid, mb } = await userWithMailbox();
    await seedThread(mb.id, { subject: "normal", last_message_at: 2000 });
    const imp = await seedThread(mb.id, { subject: "vip", important: 1, important_source: "auto", last_message_at: 3000 });
    const r = await (await api(sid, "/threads?folder=inbox")).json<any>();
    expect(r.important.map((x: any) => x.id)).toEqual([imp.id]);
    expect(r.threads.map((x: any) => x.subject)).toEqual(["normal"]);
  });

  it("does not pin important when a label filter is set", async () => {
    const { user, sid, mb } = await userWithMailbox();
    const lid = crypto.randomUUID();
    await testEnv().DB.prepare(`INSERT INTO labels (id, user_id, name, description, position, created_at) VALUES (?, ?, 'L', '', 0, 1)`).bind(lid, user.id).run();
    const imp = await seedThread(mb.id, { important: 1, label_id: lid });
    const r = await (await api(sid, `/threads?folder=inbox&label=${lid}`)).json<any>();
    expect(r.important).toEqual([]);
    expect(r.threads.map((x: any) => x.id)).toEqual([imp.id]);
  });

  it("excludes sent_only threads from folders and includes them in sent", async () => {
    const { sid, mb } = await userWithMailbox();
    const sent = await seedThread(mb.id, { is_sent_only: 1 });
    await seedMessage(mb.id, sent.id, { is_from_me: 1 });
    const normal = await seedThread(mb.id, { bucket: "archive" });
    const inbox = await (await api(sid, "/threads?folder=inbox")).json<any>();
    expect(inbox.threads.map((x: any) => x.id)).not.toContain(sent.id);
    const archive = await (await api(sid, "/threads?folder=archive")).json<any>();
    expect(archive.threads.map((x: any) => x.id)).toEqual([normal.id]);
    const sentRes = await (await api(sid, "/threads?folder=sent")).json<any>();
    expect(sentRes.threads.map((x: any) => x.id)).toContain(sent.id);
  });

  it("scopes by mailbox and domain; unknown ids are 404", async () => {
    const { user, sid, mb } = await userWithMailbox();
    const d = await seedDomain(user.id, "other.app");
    const mb2 = await seedMailbox(user.id, { email: "x@other.app", domainId: d.id });
    const t1 = await seedThread(mb.id, { subject: "one" });
    const t2 = await seedThread(mb2.id, { subject: "two" });
    const r1 = await (await api(sid, `/threads?mailbox=${mb.id}`)).json<any>();
    expect(r1.threads.map((x: any) => x.id)).toEqual([t1.id]);
    const r2 = await (await api(sid, `/threads?domain=${d.id}`)).json<any>();
    expect(r2.threads.map((x: any) => x.id)).toEqual([t2.id]);
    expect((await api(sid, `/threads?mailbox=${crypto.randomUUID()}`)).status).toBe(404);
    expect((await api(sid, `/threads?domain=${crypto.randomUUID()}`)).status).toBe(404);
  });

  it("returns empty results for a user with zero mailboxes", async () => {
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const r = await api(sid, "/threads");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ important: [], threads: [], next_cursor: null });
    const counts = await (await api(sid, "/counts")).json<any>();
    expect(counts).toEqual({ inbox: 0, spam: 0, drafts: 0, scheduled: 0, by_mailbox: {} });
  });
});

describe("Gmail invisibility", () => {
  it("gmail accounts and their mail are invisible everywhere", async () => {
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const gmail = await seedMailbox(user.id, { provider: "gmail", email: "me@gmail.com" });
    const gth = await seedThread(gmail.id, { unread: 1 });
    await seedMessage(gmail.id, gth.id, { text: "gmailsecretword" });
    await seedContact(gmail.id, "gpal@x.com", "allowed");

    const me = await (await api(sid, "/me")).json<any>();
    expect(me.mailboxes).toEqual([]);

    const threads = await (await api(sid, "/threads")).json<any>();
    expect(threads.threads).toEqual([]);
    const counts = await (await api(sid, "/counts")).json<any>();
    expect(counts.inbox).toBe(0);
    const search = await (await api(sid, "/search?q=gmailsecretword")).json<any>();
    expect(search.threads).toEqual([]);
    const suggest = await (await api(sid, "/contacts/suggest?q=gpal")).json<any>();
    expect(suggest.contacts).toEqual([]);
    // Detail and attachment access 404 too.
    expect((await api(sid, `/threads/${gth.id}`)).status).toBe(404);
    const act = await api(sid, "/threads/actions", { method: "POST", body: JSON.stringify({ ids: [gth.id], action: "read" }) });
    expect((await act.json<any>()).count).toBe(0);
  });

  it("retention leaves gmail threads alone", async () => {
    const { sweepRetention } = await import("../src/worker/blobs");
    const user = await seedUser({ settings: { deleteAfterDays: 1 } });
    const gmail = await seedMailbox(user.id, { provider: "gmail" });
    const aged = Date.now() - 10 * 86_400_000;
    const old = await seedThread(gmail.id, { bucket: "trash", last_message_at: aged, updated_at: aged });
    const dom = await seedMailbox(user.id, { provider: "domain" });
    const doomed = await seedThread(dom.id, { bucket: "trash", last_message_at: aged, updated_at: aged });
    const keep = await seedThread(dom.id, { bucket: "inbox", last_message_at: aged, updated_at: aged });
    await sweepRetention(testEnv());
    const db = testEnv().DB;
    expect(await db.prepare(`SELECT id FROM threads WHERE id = ?`).bind(old.id).first()).not.toBeNull();
    expect(await db.prepare(`SELECT id FROM threads WHERE id = ?`).bind(doomed.id).first()).toBeNull();
    expect(await db.prepare(`SELECT id FROM threads WHERE id = ?`).bind(keep.id).first()).not.toBeNull();
  });
});

describe("GET /threads/:id", () => {
  it("returns the thread without marking it read — read is an explicit action", async () => {
    const { sid, mb } = await userWithMailbox();
    const th = await seedThread(mb.id, { unread: 1 });
    await seedMessage(mb.id, th.id, { unread: 1 });
    const full = await (await api(sid, `/threads/${th.id}`)).json<any>();
    expect(full.unread).toBe(true);
    const row = await testEnv().DB.prepare(`SELECT unread FROM threads WHERE id = ?`).bind(th.id).first<{ unread: number }>();
    expect(row!.unread).toBe(1);
    await api(sid, "/threads/actions", { method: "POST", body: JSON.stringify({ ids: [th.id], action: "read" }) });
    const row2 = await testEnv().DB.prepare(`SELECT unread FROM threads WHERE id = ?`).bind(th.id).first<{ unread: number }>();
    expect(row2!.unread).toBe(0);
  });

  it("a malformed cid: ref does not break the thread view", async () => {
    const { sid, mb } = await userWithMailbox();
    const db = testEnv().DB;
    const th = await seedThread(mb.id);
    const m = await seedMessage(mb.id, th.id);
    // `100%_logo@x` is not valid percent-encoding — decodeURIComponent would throw without the guard.
    await db.prepare(`UPDATE messages SET html_body = ? WHERE id = ?`).bind(`<p>hi</p><img src="cid:100%_logo@x">`, m.id).run();
    await db
      .prepare(`INSERT INTO attachments (id, message_id, thread_id, account_id, gmail_attachment_id, filename, mime_type, size, content_id, is_inline, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind("att1", m.id, th.id, mb.id, "att1", "logo.png", "image/png", 10, "logo@x", 1, 1)
      .run();
    const r = await api(sid, `/threads/${th.id}`);
    expect(r.status).toBe(200);
    const full = await r.json<any>();
    expect(full.messages[0].html_body).toContain("cid:100%_logo@x");
  });

  it("404s on a foreign user's thread", async () => {
    const { mb } = await userWithMailbox();
    const th = await seedThread(mb.id);
    const other = await seedUser();
    const sid2 = await insertSession(other.id);
    expect((await api(sid2, `/threads/${th.id}`)).status).toBe(404);
  });
});
