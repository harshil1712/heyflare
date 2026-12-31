import { describe, expect, it } from "vitest";
import { grantToken, insertSession, mcpCall, seedDomain, seedMailbox, seedMessage, seedThread, seedUser, testEnv } from "./helpers";

const call = async (token: string, name: string, args: unknown, id = 9) => {
  const r = await mcpCall(token, "tools/call", { name, arguments: args }, id);
  const content = r.json?.result?.content?.[0]?.text;
  const data = (() => { try { return content ? JSON.parse(content) : null; } catch { return null; } })();
  return { status: r.status, isError: !!r.json?.result?.isError, data, text: content };
};

async function setup() {
  const u = await seedUser();
  const d = await seedDomain(u.id, "acme.test");
  const mb = await seedMailbox(u.id, { email: "hello@acme.test", domainId: d.id });
  const s = await insertSession(u.id);
  const token = await grantToken(["mail:read", "mail:write"], s);
  return { u, d, mb, s, token };
}

describe("mcp tools", () => {
  it("lists mailboxes with domain and label ids", async () => {
    const { d, mb, token } = await setup();
    const r = await call(token, "list_mailboxes", {});
    expect(r.data.domains[0].id).toBe(d.id);
    expect(r.data.domains[0].mailboxes[0].id).toBe(mb.id);
  });

  it("keeps other users' threads and domains out of reach", async () => {
    const { token } = await setup();
    const other = await seedUser();
    const d2 = await seedDomain(other.id, "other.test");
    const mb2 = await seedMailbox(other.id, { domainId: d2.id });
    const t2 = await seedThread(mb2.id);
    const r = await call(token, "read_thread", { thread_id: t2.id });
    expect(r.isError).toBe(true);
    // A path-traversal id must not reach other internal routes.
    const trav = await call(token, "read_thread", { thread_id: "../me" });
    expect(trav.isError).toBe(true);
    const kb = await call(token, "search_knowledge", { domain_id: d2.id, query: "x" });
    expect(kb.isError).toBe(true);
  });

  it("drafts a reply with defaults, signature and escaped HTML", async () => {
    const { mb, s, token } = await setup();
    await testEnv().DB.prepare(`UPDATE accounts SET signature = ? WHERE id = ?`).bind("-- The Team\nacme.test", mb.id).run();
    const th = await seedThread(mb.id, { subject: "Pricing" });
    await seedMessage(mb.id, th.id, { from_email: "customer@x.test", subject: "Pricing", text: "What does it cost?" });
    const r = await call(token, "create_draft", { thread_id: th.id, body: "Yes — <b>10</b> a month.\nSecond line." });
    expect(r.isError).toBe(false);
    expect(r.data.url).toContain("/drafts");
    const draft = await testEnv().DB.prepare(`SELECT * FROM drafts WHERE id = ?`).bind(r.data.draft_id).first<any>();
    expect(draft.thread_id).toBe(th.id);
    expect(draft.to_json).toContain("customer@x.test");
    expect(draft.subject).toBe("Re: Pricing");
    expect(draft.body_html).toContain("&lt;b&gt;10&lt;/b&gt; a month.<br>Second line.");
    expect(draft.body_html).toContain('<div data-signature>');
    expect(draft.body_html).toContain("-- The Team<br>acme.test");
    const res = await mcpCall(token, "tools/call", { name: "create_draft", arguments: { body: "x" } });
    expect(res.json?.result?.isError).toBe(true);
    void s;
  });

  it("moves threads and reads without touching unread", async () => {
    const { mb, token } = await setup();
    const th = await seedThread(mb.id, { unread: 1 });
    await seedMessage(mb.id, th.id, { unread: 1 });
    const read = await call(token, "read_thread", { thread_id: th.id });
    expect(read.data.messages.length).toBe(1);
    expect((await testEnv().DB.prepare(`SELECT unread FROM threads WHERE id = ?`).bind(th.id).first<any>()).unread).toBe(1);
    const mv = await call(token, "update_threads", { thread_ids: [th.id], action: "archive" });
    expect(mv.isError).toBe(false);
    expect((await testEnv().DB.prepare(`SELECT bucket FROM threads WHERE id = ?`).bind(th.id).first<any>()).bucket).toBe("archive");
  });
});
