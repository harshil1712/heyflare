import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, seedThread, seedMessage, seedContact, insertSession, api } from "./helpers";

async function setup() {
  const user = await seedUser();
  const sid = await insertSession(user.id);
  const mb = await seedMailbox(user.id, { email: "me@example.com" });
  return { user, sid, mb, db: testEnv().DB };
}

const suggest = (sid: string, q = "") => api(sid, `/contacts/suggest${q ? `?q=${encodeURIComponent(q)}` : ""}`);

describe("GET /contacts/suggest", () => {
  it("excludes a sender blocked owner-wide, even via another mailbox's thread", async () => {
    const { user, sid, mb } = await setup();
    const mb2 = await seedMailbox(user.id, { email: "two@example.com" });
    // The sender has contact rows on both mailboxes.
    await seedContact(mb.id, "spammer@evil.com");
    await seedContact(mb2.id, "spammer@evil.com");
    // Mark them spam through a thread on mailbox A only.
    const t = await seedThread(mb.id, { last_from_email: "spammer@evil.com" });
    await seedMessage(mb.id, t.id, { from_email: "spammer@evil.com" });
    let r = await api(sid, "/threads/actions", { method: "POST", body: JSON.stringify({ ids: [t.id], action: "spam" }) });
    expect(r.status).toBe(200);
    let res = await (await suggest(sid, "spammer")).json<{ contacts: { email: string }[] }>();
    expect(res.contacts.map((c) => c.email)).not.toContain("spammer@evil.com");
    // not_spam allows them again.
    r = await api(sid, "/threads/actions", { method: "POST", body: JSON.stringify({ ids: [t.id], action: "not_spam" }) });
    expect(r.status).toBe(200);
    res = await (await suggest(sid, "spammer")).json<{ contacts: { email: string }[] }>();
    expect(res.contacts.map((c) => c.email)).toContain("spammer@evil.com");
  });

  it("accepts a query longer than 50 bytes", async () => {
    const { sid, mb } = await setup();
    await seedContact(mb.id, "long@example.com");
    const r = await suggest(sid, "x".repeat(60));
    expect(r.status).toBe(200);
  });
});
