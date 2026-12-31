import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, seedThread, seedMessage, insertSession, api, makeParsed, receive } from "./helpers";

describe("search", () => {
  it("matches subject, sender and body as substrings, and excludes trash and spam", async () => {
    const env = testEnv();
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    const th = (await receive(env, mb, makeParsed({ subject: "zebra agreement", text: "quixotic body words" })))!;

    // Mid-word substring and body match.
    for (const q of ["quixot", "zebra", "sender@example.com"]) {
      const j = await (await api(sid, `/search?q=${q}`)).json<any>();
      expect(j.threads.map((t: any) => t.id)).toEqual([th.id]);
    }

    // Same words in spam and trash threads must not surface.
    const spamTh = await seedThread(mb.id, { bucket: "spam" });
    await seedMessage(mb.id, spamTh.id, { text: "quixotic body words" });
    const trashTh = await seedThread(mb.id, { bucket: "trash" });
    await seedMessage(mb.id, trashTh.id, { text: "quixotic body words" });
    const j = await (await api(sid, "/search?q=quixotic")).json<any>();
    expect(j.threads.length).toBe(1);
  });

  it("accepts a >50-byte query", async () => {
    const env = testEnv();
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    const long = "a very long search phrase well over fifty bytes in length yes indeed";
    await receive(env, mb, makeParsed({ text: `prefix ${long} suffix` }));
    const r = await api(sid, `/search?q=${encodeURIComponent(long)}`);
    expect(r.status).toBe(200);
    expect((await r.json<any>()).threads.length).toBe(1);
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
    for (let i = 0; i < 55; i++) await receive(env, mb, makeParsed({ text: `pageword body ${i}` }));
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
