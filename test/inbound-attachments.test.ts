import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, insertSession, api, receive } from "./helpers";

function rawMail(attachmentBytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < attachmentBytes.length; i += 32768) bin += String.fromCharCode(...attachmentBytes.subarray(i, i + 32768));
  const b64 = btoa(bin);
  const parts: string[] = [];
  for (let i = 0; i < b64.length; i += 76) parts.push(b64.slice(i, i + 76));
  return [
    "From: Sender <sender@example.com>",
    "To: me@example.com",
    "Subject: big file",
    "Message-ID: <big1@example.com>",
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=BND",
    "",
    "--BND",
    "Content-Type: text/plain",
    "",
    "see attached",
    "--BND",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="big.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    ...parts,
    "--BND--",
  ].join("\r\n");
}

describe("large inbound attachments", () => {
  it("a >1 MB attachment lands in R2 and downloads intact", async () => {
    const env = testEnv();
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    const { parseInbound } = await import("../src/worker/mime");
    const bytes = new Uint8Array(1_200_000);
    for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
    const parsed = await parseInbound(rawMail(bytes), "sender@example.com", "me@example.com");
    const th = await receive(env, mb, parsed);
    expect(th).not.toBeNull();
    const att = await env.DB.prepare(`SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.account_id = ?`).bind(mb.id).first<any>();
    expect(att.size).toBe(1_200_000);
    // Deterministic key — no r2_key column needed.
    expect(await env.ATTACHMENTS.get(`att/${mb.id}/${att.id}`)).not.toBeNull();
    // Download through the route.
    const res = await api(sid, `/messages/${att.message_id}/attachments/${att.id}`);
    expect(res.status).toBe(200);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(got).toEqual(bytes);
  });
  it("deleting two threads that each have an attachment removes both R2 objects", async () => {
    const env = testEnv();
    const user = await seedUser();
    const sid = await insertSession(user.id);
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    const { makeParsed } = await import("./helpers");
    const keys: string[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const th = await receive(
        env,
        mb,
        makeParsed({ attachments: [{ filename: `f${i}.pdf`, mimeType: "application/pdf", contentId: "", isInline: false, bytes: new Uint8Array(10 + i) }] })
      );
      ids.push(th!.id);
      const att = await env.DB.prepare(`SELECT id, account_id FROM attachments WHERE thread_id = ?`).bind(th!.id).first<any>();
      keys.push(`att/${att.account_id}/${att.id}`);
      expect(await env.ATTACHMENTS.get(keys[i])).not.toBeNull();
    }
    await env.DB.batch(ids.map((id) => env.DB.prepare(`UPDATE threads SET bucket = 'trash' WHERE id = ?`).bind(id)));
    const r = await api(sid, "/threads/actions", { method: "POST", body: JSON.stringify({ ids, action: "delete" }) });
    expect((await r.json<any>()).count).toBe(2);
    for (const k of keys) expect(await env.ATTACHMENTS.get(k)).toBeNull();
  });
});

describe("handleInboundEmail failure modes", () => {
  function fakeMessage(raw: string, opts: { to?: string; rawSize?: number } = {}) {
    const rejected: string[] = [];
    return {
      rejected,
      msg: {
        from: "sender@example.com",
        to: opts.to ?? "me@example.com",
        headers: new Headers(),
        raw: new ReadableStream({ start: (ctl) => { ctl.enqueue(new TextEncoder().encode(raw)); ctl.close(); } }),
        rawSize: opts.rawSize ?? new TextEncoder().encode(raw).length,
        setReject: (r: string) => rejected.push(r),
      },
    };
  }

  const simple = ["From: a@x.com", "To: me@example.com", "Subject: hi", "Message-ID: <s1@x>", "", "body"].join("\r\n");

  it("too-large mail is permanently rejected", async () => {
    const env = testEnv();
    await seedUser();
    const { handleInboundEmail } = await import("../src/worker/inbound");
    const { msg, rejected } = fakeMessage(simple, { rawSize: 26 * 1024 * 1024 });
    await handleInboundEmail(msg, env);
    expect(rejected.length).toBe(1);
  });

  it("mail to an unknown address is permanently rejected", async () => {
    const env = testEnv();
    const user = await seedUser();
    await seedMailbox(user.id, { email: "me@example.com" });
    const { handleInboundEmail } = await import("../src/worker/inbound");
    const { msg, rejected } = fakeMessage(simple, { to: "ghost@example.com" });
    await handleInboundEmail(msg, env);
    expect(rejected).toEqual(["550 5.1.1 No such mailbox"]);
  });

  it("a storage failure throws instead of setReject and leaves no rows", async () => {
    const env = testEnv();
    const user = await seedUser();
    const mb = await seedMailbox(user.id, { email: "me@example.com" });
    const { handleInboundEmail } = await import("../src/worker/inbound");
    const { msg, rejected } = fakeMessage(simple);
    const real = env.DB.batch.bind(env.DB);
    env.DB.batch = (() => Promise.reject(new Error("d1 down"))) as typeof env.DB.batch;
    await expect(handleInboundEmail(msg, env)).rejects.toThrow("d1 down");
    env.DB.batch = real;
    expect(rejected).toEqual([]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>()).toEqual({ n: 0 });
    // The redelivered copy stores once.
    const again = fakeMessage(simple);
    await handleInboundEmail(again.msg, env);
    expect(again.rejected).toEqual([]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE account_id = ?`).bind(mb.id).first<{ n: number }>()).toEqual({ n: 1 });
  });
});
