import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, seedDomain, seedThread, insertSession, api } from "./helpers";

async function setup() {
  const user = await seedUser();
  const sid = await insertSession(user.id);
  const other = await seedUser();
  const sid2 = await insertSession(other.id);
  const mb = await seedMailbox(user.id, { email: "me@example.com" });
  const mb2 = await seedMailbox(other.id, { email: "theirs@example.com" });
  const dom = await seedDomain(user.id, "example.com");
  const dom2 = await seedDomain(other.id, "theirs.com");
  return { user, sid, sid2, mb, mb2, dom, dom2, other };
}

describe("scope + ownership", () => {
  it("foreign mailbox/domain ids are 404 across scoped routes", async () => {
    const { sid, mb2, dom2 } = await setup();
    for (const path of [`/threads?mailbox=${mb2.id}`, `/threads?domain=${dom2.id}`, `/counts?mailbox=${mb2.id}`, `/search?q=x&mailbox=${mb2.id}`, `/drafts?domain=${dom2.id}`, `/contacts/suggest?mailbox=${mb2.id}`]) {
      expect((await api(sid, path)).status, path).toBe(404);
    }
  });

  it("foreign ids on item routes are 404", async () => {
    const { sid, sid2, mb, mb2 } = await setup();
    const th = await seedThread(mb.id);
    const foreignThread = await seedThread(mb2.id);
    expect((await api(sid, `/threads/${foreignThread.id}`)).status).toBe(404);
    expect((await api(sid2, `/threads/${th.id}`)).status).toBe(404);
    // Drafts
    const draft = await (await api(sid, "/drafts", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, to: ["a@b.c"] }) })).json<any>();
    expect((await api(sid2, `/drafts/${draft.id}`, { method: "PATCH", body: "{}" })).status).toBe(404);
    expect((await api(sid2, `/drafts/${draft.id}`, { method: "DELETE" })).status).toBe(404);
    // Mailbox row itself
    expect((await api(sid2, `/mailboxes/${mb.id}`, { method: "PATCH", body: "{}" })).status).toBe(404);
    expect((await api(sid2, `/mailboxes/${mb.id}`, { method: "DELETE" })).status).toBe(404);
    // Domain row
    expect((await api(sid2, `/domains/${crypto.randomUUID()}`, { method: "PATCH", body: "{}" })).status).toBe(404);
    // Send from a foreign mailbox
    const r = await api(sid2, "/send", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, to: ["a@b.c"], subject: "x", body_html: "y" }) });
    expect(r.status).toBe(400);
  });

  it("labels are owner-wide but scoped to the owner", async () => {
    const { sid, sid2, user, mb } = await setup();
    const created = await (await api(sid, "/labels", { method: "POST", body: JSON.stringify({ name: "Work", description: "job stuff" }) })).json<any>();
    const list = await (await api(sid, "/labels")).json<any[]>();
    expect(list.some((l) => l.id === created.id)).toBe(true);
    // Other user cannot see/patch/delete it.
    expect((await api(sid2, `/labels/${created.id}`, { method: "PATCH", body: "{}" })).status).toBe(404);
    expect((await api(sid2, `/labels/${created.id}`, { method: "DELETE" })).status).toBe(404);
    // But it applies to threads in any of the owner's mailboxes.
    const th = await seedThread(mb.id);
    await api(sid, "/threads/actions", { method: "POST", body: JSON.stringify({ ids: [th.id], action: "label", label_id: created.id }) });
    const detail = await (await api(sid, `/threads/${th.id}?peek=1`)).json<any>();
    expect(detail.label_id).toBe(created.id);
  });
});

describe("labels API rules", () => {
  it("enforces name limits, uniqueness, and the 20-label cap", async () => {
    const { sid } = await setup();
    expect((await api(sid, "/labels", { method: "POST", body: JSON.stringify({ name: "  " }) })).status).toBe(400);
    await api(sid, "/labels", { method: "POST", body: JSON.stringify({ name: "Dup" }) });
    expect((await api(sid, "/labels", { method: "POST", body: JSON.stringify({ name: "dup" }) })).status).toBe(409);
    for (let i = 0; i < 19; i++) await api(sid, "/labels", { method: "POST", body: JSON.stringify({ name: `L${i}` }) });
    expect((await api(sid, "/labels", { method: "POST", body: JSON.stringify({ name: "L19" }) })).status).toBe(400);
  });

  it("deleting a label clears it off threads", async () => {
    const { sid, mb } = await setup();
    const l = await (await api(sid, "/labels", { method: "POST", body: JSON.stringify({ name: "X" }) })).json<any>();
    const th = await seedThread(mb.id, { label_id: l.id, label_source: "user" });
    await api(sid, `/labels/${l.id}`, { method: "DELETE" });
    const row = await testEnv().DB.prepare(`SELECT label_id, label_source FROM threads WHERE id = ?`).bind(th.id).first<any>();
    expect(row.label_id).toBeNull();
    expect(row.label_source).toBeNull();
  });
});
