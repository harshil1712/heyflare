import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, seedThread, seedMessage, insertSession, api, makeParsed, addr } from "./helpers";
import { ingestParsed } from "../src/worker/ingest";

describe("search", () => {
  it("finds message bodies via FTS and excludes trash and spam", async () => {
    const env = testEnv();
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    await ingestParsed(env, mb, [makeParsed({ externalId: "k1", threadId: "t1", text: "quixotic zebra agreement" })]);
    // Same words in spam and trash threads must not surface.
    const spamTh = await seedThread(mb.id, { bucket: "spam" });
    await seedMessage(mb.id, spamTh.id, { text: "quixotic zebra agreement" });
    const trashTh = await seedThread(mb.id, { bucket: "trash" });
    await seedMessage(mb.id, trashTh.id, { text: "quixotic zebra agreement" });

    const r = await api(sid, "/search?q=quixotic");
    const j = await r.json<any>();
    expect(j.threads.length).toBe(1);
    expect(j.threads[0].id).toBe((await env.DB.prepare(`SELECT id FROM threads WHERE gmail_thread_id = 't1'`).first<{ id: string }>())!.id);
  });

  it("empty query and no mailboxes return empty", async () => {
    const user = await seedUser();
    const sid = await insertSession(user.id);
    expect(await (await api(sid, "/search?q=")).json()).toEqual({ threads: [], next: null });
  });
});

describe("paging", () => {
  it("search pages do not repeat", async () => {
    const env = testEnv();
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    const msgs = Array.from({ length: 55 }, (_, i) => makeParsed({ externalId: `pg${i}`, threadId: `tpg${i}`, text: `pageword body ${i}` }));
    await ingestParsed(env, mb, msgs);
    const p0 = await (await api(sid, "/search?q=pageword&page=0")).json<any>();
    const p1 = await (await api(sid, "/search?q=pageword&page=1")).json<any>();
    const ids0 = p0.threads.map((t: any) => t.id);
    const ids1 = p1.threads.map((t: any) => t.id);
    expect(ids0.length).toBe(50);
    expect(p0.next).toBe(1);
    expect(ids1.length).toBe(5);
    expect(ids1.every((id: string) => !ids0.includes(id))).toBe(true);
  });
});
