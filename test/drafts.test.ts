import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, insertSession, api, receive } from "./helpers";

async function setup() {
  const user = await seedUser();
  const sid = await insertSession(user.id);
  const mb = await seedMailbox(user.id, { email: "me@example.com" });
  return { user, sid, mb, env: testEnv() };
}

async function makeDraft(sid: string, mailbox_id: string, extra: object = {}) {
  const r = await api(sid, "/drafts", { method: "POST", body: JSON.stringify({ mailbox_id, to: ["them@x.com"], subject: "hi", body_html: "<p>yo</p>", ...extra }) });
  return r.json<any>();
}

/** Full-overwrite PATCH body — every field is required. */
const patchBody = (mailbox_id: string, extra: object = {}) => ({ mailbox_id, to: ["them@x.com"], cc: [], bcc: [], subject: "hi", body_html: "<p>yo</p>", ...extra });

// api() always sets content-type json — FormData needs it absent.
async function apiForm(sid: string, path: string, fd: FormData) {
  const { SELF } = await import("cloudflare:test");
  return SELF.fetch(`http://localhost/api${path}`, { method: "POST", body: fd, headers: { cookie: `hey_session=${sid}` } });
}

describe("drafts", () => {
  it("creates, patches, lists and deletes drafts", async () => {
    const { sid, mb } = await setup();
    const d = await makeDraft(sid, mb.id);
    expect(d.mailbox_id).toBe(mb.id);
    expect(d.attachments).toEqual([]);
    const patched = await (await api(sid, `/drafts/${d.id}`, { method: "PATCH", body: JSON.stringify(patchBody(mb.id, { subject: "changed" })) })).json<any>();
    expect(patched.subject).toBe("changed");
    const list = await (await api(sid, "/drafts")).json<any[]>();
    expect(list.map((x) => x.id)).toEqual([d.id]);
    await api(sid, `/drafts/${d.id}`, { method: "DELETE" });
    expect((await (await api(sid, "/drafts")).json<any[]>()).length).toBe(0);
  });

  it("stores an attachment in R2 and removes it with the draft", async () => {
    const { sid, mb, env } = await setup();
    const d = await makeDraft(sid, mb.id);
    const fd = new FormData();
    fd.set("file", new File([new Uint8Array(1234)], "report.pdf", { type: "application/pdf" }));
    const up = await (await apiForm(sid, `/drafts/${d.id}/attachments`, fd)).json<any>();
    expect(up.size).toBe(1234);
    const row = await env.DB.prepare(`SELECT id FROM draft_attachments WHERE id = ?`).bind(up.id).first<any>();
    const key = `drafts/${d.id}/${row.id}`;
    expect(await env.ATTACHMENTS.get(key)).not.toBeNull();
    // Deleting the draft removes the R2 object.
    await api(sid, `/drafts/${d.id}`, { method: "DELETE" });
    expect(await env.ATTACHMENTS.get(key)).toBeNull();
  });

  it("enforces the 18 MB per-draft cap", async () => {
    const { sid, mb } = await setup();
    const d = await makeDraft(sid, mb.id);
    const big = new FormData();
    big.set("file", new File([new Uint8Array(18 * 1024 * 1024 + 1)], "huge.bin"));
    const res = await apiForm(sid, `/drafts/${d.id}/attachments`, big);
    expect(res.status).toBe(413);
    expect((await res.json<any>()).error).toBe("attachments_too_large");
  });

  it("copies attachments from an owned message (forward)", async () => {
    const { sid, mb, env } = await setup();
    const { makeParsed } = await import("./helpers");
    await receive(
      env,
      mb,
      makeParsed({
        attachments: [{ filename: "orig.png", mimeType: "image/png", contentId: "", isInline: false, bytes: new Uint8Array(100) }],
      })
    );
    const msg = await env.DB.prepare(`SELECT id FROM messages WHERE account_id = ?`).bind(mb.id).first<{ id: string }>();
    const d = await makeDraft(sid, mb.id, { copy_attachments_from: msg!.id });
    expect(d.attachments.length).toBe(1);
    expect(d.attachments[0].filename).toBe("orig.png");
    const foreign = await makeDraft(sid, mb.id, { copy_attachments_from: crypto.randomUUID() });
    expect(foreign.error).toBe("message_not_found");
  });

  it("PATCH on a failed draft clears send_at and revives it", async () => {
    const { sid, mb, env } = await setup();
    const d = await makeDraft(sid, mb.id);
    await env.DB.prepare(`UPDATE drafts SET status = 'failed', error = 'nope', send_at = ? WHERE id = ?`).bind(Date.now() - 1000, d.id).run();
    const p = await api(sid, `/drafts/${d.id}`, { method: "PATCH", body: JSON.stringify(patchBody(mb.id, { subject: "retry" })) });
    expect(p.status).toBe(200);
    const row = await env.DB.prepare(`SELECT status, send_at, error FROM drafts WHERE id = ?`).bind(d.id).first<any>();
    expect(row.status).toBe("draft");
    expect(row.send_at).toBeNull();
    expect(row.error).toBeNull();
  });

  it("PATCH refuses a scheduled draft", async () => {
    const { sid, mb } = await setup();
    const d = await makeDraft(sid, mb.id);
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, send_at: Date.now() + 3_600_000 }) });
    expect(r.status).toBe(200);
    const p = await api(sid, `/drafts/${d.id}`, { method: "PATCH", body: JSON.stringify(patchBody(mb.id, { subject: "nope" })) });
    expect(p.status).toBe(409);
  });
});

describe("send", () => {
  it("rejects too many recipients", async () => {
    const { sid, mb } = await setup();
    const to = Array.from({ length: 51 }, (_, i) => `r${i}@x.com`);
    const d = await makeDraft(sid, mb.id, { to });
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id }) });
    expect(r.status).toBe(400);
    expect((await r.json<any>()).error).toBe("too_many_recipients");
  });

  it("an immediate /send deletes the draft and stores the sent copy", async () => {
    const { sid, mb, env } = await setup();
    const sent: any[] = [];
    env.EMAIL = { send: async (m: any) => (sent.push(m), { messageId: "prov-1@x" }) };
    const d = await makeDraft(sid, mb.id);
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id }) });
    expect(r.status).toBe(200);
    expect(sent.length).toBe(1);
    expect(await env.DB.prepare(`SELECT id FROM drafts WHERE id = ?`).bind(d.id).first()).toBeNull();
    const copy = await env.DB.prepare(`SELECT is_from_me FROM messages WHERE account_id = ?`).bind(mb.id).first<any>();
    expect(copy.is_from_me).toBe(1);
  });

  it("a scheduled send carries its attachments through the provider", async () => {
    const { sid, mb, env } = await setup();
    const sent: any[] = [];
    env.EMAIL = { send: async (m: any) => (sent.push(m), { messageId: "prov-1@x" }) };
    const d = await makeDraft(sid, mb.id);
    const fd = new FormData();
    fd.set("file", new File([new Uint8Array(42)], "f.bin"));
    await apiForm(sid, `/drafts/${d.id}/attachments`, fd);
    const at = Date.now() + 60_000;
    await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, send_at: at }) });
    const { sendScheduledDraft } = await import("../src/worker/send");
    const r = await sendScheduledDraft(env, d.id, at);
    expect(r.status).toBe("sent");
    expect(sent.length).toBe(1);
    expect(sent[0].attachments.length).toBe(1);
    // Draft is gone after a successful send.
    expect(await env.DB.prepare(`SELECT id FROM drafts WHERE id = ?`).bind(d.id).first()).toBeNull();
    // The sent copy kept its attachment.
    const att = await env.DB.prepare(`SELECT COUNT(*) AS n FROM attachments WHERE account_id = ?`).bind(mb.id).first<{ n: number }>();
    expect(att!.n).toBe(1);
  });

  it("claims a draft once — a second immediate send can't double-send", async () => {
    const { sid, mb, env } = await setup();
    let calls = 0;
    env.EMAIL = { send: async () => (calls++, { messageId: "x@y" }) };
    const d = await makeDraft(sid, mb.id);
    const send = () => api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id }) });
    const [r1, r2] = await Promise.all([send(), send()]);
    const statuses = [r1.status, r2.status];
    expect(statuses.filter((s) => s === 200).length).toBe(1);
    expect(calls).toBe(1);
  });

  it("a failed scheduleTimer puts the draft back and returns 502", async () => {
    const { sid, mb, env } = await setup();
    const real = env.TIMERS.create.bind(env.TIMERS);
    env.TIMERS.create = (async () => { throw new Error("workflow down"); }) as any;
    const d = await makeDraft(sid, mb.id);
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, send_at: Date.now() + 60_000 }) });
    expect(r.status).toBe(502);
    expect((await r.json<any>()).error).toBe("schedule_failed");
    const row = await env.DB.prepare(`SELECT status FROM drafts WHERE id = ?`).bind(d.id).first<{ status: string }>();
    expect(row!.status).toBe("draft");
    env.TIMERS.create = real;
  });

  it("a failed scheduled send marks the draft failed, not resent", async () => {
    const { mb, env } = await setup();
    env.EMAIL = { send: async () => { throw { code: "E_RECIPIENT_NOT_ALLOWED", message: "denied" }; } };
    const draftId = crypto.randomUUID();
    const at = Date.now() - 1000;
    await env.DB.prepare(
      `INSERT INTO drafts (id, account_id, to_json, cc_json, bcc_json, subject, body_html, send_at, status, created_at, updated_at) VALUES (?, ?, '[]', '[]', '[]', 'oops', 'b', ?, 'scheduled', 1, 1)`
    ).bind(draftId, mb.id, at).run();
    const { sendScheduledDraft } = await import("../src/worker/send");
    expect((await sendScheduledDraft(env, draftId, at)).status).toBe("failed");
    const row = await env.DB.prepare(`SELECT status, error FROM drafts WHERE id = ?`).bind(draftId).first<any>();
    expect(row.status).toBe("failed");
    expect(row.error).toContain("E_RECIPIENT_NOT_ALLOWED");
    // Stale call is a no-op.
    expect((await sendScheduledDraft(env, draftId, at)).status).toBe("stale");
  });
});

describe("send edge cases", () => {
  it("undo_seconds schedules and cancel restores the draft", async () => {
    const { sid, mb, env } = await setup();
    const d = await makeDraft(sid, mb.id);
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, undo_seconds: 30 }) });
    const j = await r.json<any>();
    expect(r.status).toBe(200);
    expect(j.scheduled).toBe(true);
    expect(j.send_at).toBeGreaterThan(Date.now());
    const row = await env.DB.prepare(`SELECT status FROM drafts WHERE id = ?`).bind(d.id).first<any>();
    expect(row.status).toBe("scheduled");
    const c = await api(sid, "/send/cancel", { method: "POST", body: JSON.stringify({ draft_id: d.id }) });
    expect(c.status).toBe(200);
    const restored = await env.DB.prepare(`SELECT status, send_at FROM drafts WHERE id = ?`).bind(d.id).first<any>();
    expect(restored.status).toBe("draft");
    expect(restored.send_at).toBeNull();
  });

  it("scheduling a sending draft is 409", async () => {
    const { sid, mb, env } = await setup();
    const d = await makeDraft(sid, mb.id);
    await env.DB.prepare(`UPDATE drafts SET status = 'sending' WHERE id = ?`).bind(d.id).run();
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, send_at: Date.now() + 3_600_000 }) });
    expect(r.status).toBe(409);
    expect((await r.json<any>()).error).toBe("draft_in_flight");
  });

  it("cleanup failure after accept does not mark the draft failed", async () => {
    const { sid, mb, env } = await setup();
    env.EMAIL = { send: async () => ({ messageId: "x@y" }) };
    const d = await makeDraft(sid, mb.id);
    const fd = new FormData();
    fd.set("file", new File([new Uint8Array(10)], "f.bin"));
    await apiForm(sid, `/drafts/${d.id}/attachments`, fd);
    // Provider accepts; R2 deletes then blow up.
    const saved = env.ATTACHMENTS;
    env.ATTACHMENTS = { get: saved.get.bind(saved), put: saved.put.bind(saved), delete: async () => { throw new Error("r2 down"); } } as any;
    try {
      const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id }) });
      expect(r.status).toBe(200);
      const row = await env.DB.prepare(`SELECT status FROM drafts WHERE id = ?`).bind(d.id).first<any>();
      expect(row === null || row.status !== "failed").toBe(true);
    } finally {
      env.ATTACHMENTS = saved;
    }
  });

  it("sending a draft deletes its R2 objects", async () => {
    const { sid, mb, env } = await setup();
    env.EMAIL = { send: async () => ({ messageId: "x@y" }) };
    const d = await makeDraft(sid, mb.id);
    const fd = new FormData();
    fd.set("file", new File([new Uint8Array(32)], "f.bin"));
    const up = await (await apiForm(sid, `/drafts/${d.id}/attachments`, fd)).json<any>();
    const key = `drafts/${d.id}/${up.id}`;
    expect(await env.ATTACHMENTS.get(key)).not.toBeNull();
    const at = Date.now() + 60_000;
    await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, send_at: at }) });
    const { sendScheduledDraft } = await import("../src/worker/send");
    expect((await sendScheduledDraft(env, d.id, at)).status).toBe("sent");
    expect(await env.ATTACHMENTS.get(key)).toBeNull();
  });

  it("missing attachment bytes blocks the send", async () => {
    const { sid, mb, env } = await setup();
    env.EMAIL = { send: async () => ({ messageId: "x@y" }) };
    const d = await makeDraft(sid, mb.id);
    // A draft_attachments row with no R2 object behind it.
    await env.DB.prepare(`INSERT INTO draft_attachments (id, draft_id, filename, mime_type, size, created_at) VALUES (?, ?, 'ghost.bin', 'application/octet-stream', 5, 1)`).bind(crypto.randomUUID(), d.id).run();
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id }) });
    expect(r.status).toBe(502);
    expect((await r.json<any>()).message).toContain("Re-attach");
    const row = await env.DB.prepare(`SELECT status, error FROM drafts WHERE id = ?`).bind(d.id).first<any>();
    expect(row.status).toBe("failed");
    expect(row.error).toContain("Re-attach");
  });

  it("send falls back to draft fields", async () => {
    const { sid, mb, env } = await setup();
    const sent: any[] = [];
    env.EMAIL = { send: async (m: any) => (sent.push(m), { messageId: "x@y" }) };
    const d = await makeDraft(sid, mb.id, { to: ["draft@x.com"], subject: "from draft", body_html: "<p>draft body</p>" });
    const r = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id }) });
    expect(r.status).toBe(200);
    expect(JSON.stringify(sent[0].to)).toContain("draft@x.com");
    expect(sent[0].subject).toBe("from draft");
    expect(sent[0].html).toBe("<p>draft body</p>");
  });

  it("send_at bounds", async () => {
    const { sid, mb } = await setup();
    const d = await makeDraft(sid, mb.id);
    const past = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, send_at: Date.now() - 1000 }) });
    expect(past.status).toBe(400);
    expect((await past.json<any>()).error).toBe("send_at_in_past");
    const far = await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d.id, send_at: Date.now() + 400 * 24 * 3600 * 1000 }) });
    expect(far.status).toBe(400);
    expect((await far.json<any>()).error).toBe("send_at_too_far");
  });

  it("oversized body is 413", async () => {
    const { sid, mb } = await setup();
    const big = "x".repeat(1_000_001);
    const rd = await api(sid, "/drafts", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, to: ["a@x.com"], subject: "s", body_html: big }) });
    expect(rd.status).toBe(413);
  });

  it("forward over the cap creates no draft", async () => {
    const { sid, mb, env } = await setup();
    const { makeParsed } = await import("./helpers");
    await receive(env, mb, makeParsed());
    const msg = await env.DB.prepare(`SELECT id FROM messages`).first<{ id: string }>();
    // A 19 MB attachment row (bytes irrelevant — the size sum trips the cap first).
    await env.DB.prepare(`INSERT INTO attachments (id, account_id, message_id, thread_id, gmail_attachment_id, filename, mime_type, size, content_id, is_inline, created_at) VALUES (?, ?, ?, ?, 'a', 'huge.bin', 'application/octet-stream', ?, '', 0, 1)`)
      .bind(crypto.randomUUID(), mb.id, msg!.id, crypto.randomUUID(), 19 * 1024 * 1024).run();
    const r = await api(sid, "/drafts", { method: "POST", body: JSON.stringify({ mailbox_id: mb.id, to: ["a@x.com"], copy_attachments_from: msg!.id }) });
    expect(r.status).toBe(413);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM drafts`).first<{ n: number }>())!.n).toBe(0);
  });

  it("DELETE refuses a draft that is sending, and a deleted scheduled draft goes stale", async () => {
    const { sid, mb, env } = await setup();
    // 'sending' -> 409, and the row plus its R2 object survive.
    const d1 = await makeDraft(sid, mb.id);
    const fd = new FormData();
    fd.set("file", new File([new Uint8Array(10)], "f.bin"));
    const up = await (await apiForm(sid, `/drafts/${d1.id}/attachments`, fd)).json<any>();
    const key = `drafts/${d1.id}/${up.id}`;
    await env.DB.prepare(`UPDATE drafts SET status = 'sending' WHERE id = ?`).bind(d1.id).run();
    const r1 = await api(sid, `/drafts/${d1.id}`, { method: "DELETE" });
    expect(r1.status).toBe(409);
    expect((await r1.json<any>()).error).toBe("draft_scheduled");
    expect(await env.DB.prepare(`SELECT id FROM drafts WHERE id = ?`).bind(d1.id).first()).not.toBeNull();
    expect(await env.ATTACHMENTS.get(key)).not.toBeNull();
    // 'scheduled' -> 200; its timer later finds nothing to send.
    const d2 = await makeDraft(sid, mb.id);
    const at = Date.now() + 60_000;
    await api(sid, "/send", { method: "POST", body: JSON.stringify({ draft_id: d2.id, send_at: at }) });
    const r2 = await api(sid, `/drafts/${d2.id}`, { method: "DELETE" });
    expect(r2.status).toBe(200);
    const { sendScheduledDraft } = await import("../src/worker/send");
    expect((await sendScheduledDraft(env, d2.id, at)).status).toBe("stale");
  });
});
