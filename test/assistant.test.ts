import { describe, expect, it } from "vitest";
import { api, fakeAi, fakeKnowledge, insertSession, seedDomain, seedMailbox, seedMessage, seedThread, seedUser, testEnv } from "./helpers";

async function owner() {
  const u = await seedUser();
  const d = await seedDomain(u.id, "acme.test");
  const mb = await seedMailbox(u.id, { email: "hello@acme.test", domainId: d.id });
  const s = await insertSession(u.id);
  return { u, d, mb, s };
}

const okAi = (text: string, capture?: { input?: unknown }) =>
  fakeAi((_model, input) => {
    if (capture) capture.input = input;
    return { choices: [{ message: { content: text } }] };
  });

describe("assistant draft", () => {
  it("searches only the mailbox's own domain and reaches the model", async () => {
    const { d, mb, s } = await owner();
    const kb = fakeKnowledge();
    (testEnv() as any).KNOWLEDGE = kb.ns;
    await kb.ns.create({ id: d.id }); // an empty instance still returns its chunks
    const cap: { input?: { messages: { content: string }[] } } = {};
    (testEnv() as any).AI = okAi("Drafted text", cap);
    const th = await seedThread(mb.id, { subject: "Refund question" });
    await seedMessage(mb.id, th.id, { text: "Do you refund?", subject: "Refund question" });
    const res = await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, thread_id: th.id, request: "answer about refunds" }) });
    expect(res.status).toBe(200);
    const r = await res.json<any>();
    expect(r.text).toBe("Drafted text");
    expect(r.sources).toEqual(["refunds.md"]);
    // The instance is named by the domain id — never another domain's.
    expect(kb.calls.get).toEqual([d.id]);
    expect(JSON.stringify(cap.input)).toContain("Do you refund?");
    expect(JSON.stringify(cap.input)).toContain("answer about refunds");
  });

  it("puts the domain's instructions in the prompt", async () => {
    const { d, mb, s } = await owner();
    (testEnv() as any).KNOWLEDGE = fakeKnowledge().ns;
    const cap: { input?: { messages: { content: string }[] } } = {};
    (testEnv() as any).AI = okAi("x", cap);
    await testEnv().DB.prepare(`UPDATE domains SET assistant_instructions = ? WHERE id = ?`).bind("Always offer a discount.", d.id).run();
    const res = await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, request: "hi" }) });
    expect(res.status).toBe(200);
    expect(cap.input?.messages?.[0]?.content).toContain("Always offer a discount.");
  });

  it("still drafts when the knowledge instance is missing", async () => {
    const { mb, s } = await owner();
    (testEnv() as any).KNOWLEDGE = fakeKnowledge().ns; // get() throws "not found"
    (testEnv() as any).AI = okAi("still works");
    const res = await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, request: "hello" }) });
    expect(res.status).toBe(200);
    expect((await res.json<any>()).text).toBe("still works");
  });

  it("rejects a mailbox the user doesn't own, a threadless body, and another mailbox's thread", async () => {
    const { mb, s, u } = await owner();
    const other = await seedUser();
    const mb2 = await seedMailbox(other.id);
    (testEnv() as any).AI = okAi("x");
    expect((await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb2.id, request: "x" }) })).status).toBe(400);
    expect((await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id }) })).status).toBe(400);
    const foreignThread = await seedThread(mb2.id);
    expect((await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, thread_id: foreignThread.id }) })).status).toBe(404);
    // And a thread from a different owned mailbox is not this mailbox's thread.
    const mb3 = await seedMailbox(u.id);
    const t3 = await seedThread(mb3.id);
    expect((await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, thread_id: t3.id }) })).status).toBe(404);
  });

  it("502s when the model fails", async () => {
    const { mb, s } = await owner();
    (testEnv() as any).AI = fakeAi(() => Promise.reject(new Error("model gone")));
    const res = await api(s, "/assistant/draft", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, request: "x" }) });
    expect(res.status).toBe(502);
    expect((await res.json<any>()).error).toBe("assistant_failed");
  });
});

describe("domain knowledge", () => {
  const upload = (s: string, domainId: string, name = "notes.md", size = 12) =>
    api(s, `/domains/${domainId}/knowledge`, {
      method: "POST",
      body: (() => {
        const f = new FormData();
        f.append("file", new File([new Uint8Array(size)], name, { type: "text/markdown" }));
        return f;
      })(),
    });

  it("creates the instance on the first upload, lists, and deletes items", async () => {
    const { d, s } = await owner();
    const kb = fakeKnowledge();
    (testEnv() as any).KNOWLEDGE = kb.ns;
    const res = await upload(s, d.id);
    expect(res.status).toBe(200);
    expect(kb.calls.create).toEqual([d.id]);
    const item = await res.json<any>();
    expect(item.status).toBe("ready");
    const list = await api(s, `/domains/${d.id}/knowledge`);
    expect((await list.json<any>())[0].name).toBe("notes.md");
    expect((await api(s, `/domains/${d.id}/knowledge/${item.id}`, { method: "DELETE" })).status).toBe(200);
  });

  it("rejects oversize and unsupported files, and foreign domains", async () => {
    const { d, s } = await owner();
    (testEnv() as any).KNOWLEDGE = fakeKnowledge().ns;
    expect((await upload(s, d.id, "big.md", 4 * 1024 * 1024 + 1)).status).toBe(413);
    expect((await upload(s, d.id, "evil.exe")).status).toBe(400);
    const s2 = await insertSession((await seedUser()).id);
    expect((await upload(s2, d.id)).status).toBe(404);
  });

  it("deleting the domain removes its instance", async () => {
    const { d, s } = await owner();
    const kb = fakeKnowledge();
    (testEnv() as any).KNOWLEDGE = kb.ns;
    await upload(s, d.id);
    const res = await api(s, `/domains/${d.id}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(kb.calls.delete).toEqual([d.id]);
  });
});
