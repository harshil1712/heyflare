import { describe, it, expect } from "vitest";
import { testEnv, seedUser, seedMailbox, insertSession, api } from "./helpers";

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
    const { parseInbound, deliverInbound } = await import("../src/worker/inbound");
    const bytes = new Uint8Array(1_200_000);
    for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
    const parsed = await parseInbound(rawMail(bytes), "sender@example.com", "me@example.com");
    const r = await deliverInbound(env, mb, parsed);
    expect(r.added).toBe(1);
    const att = await env.DB.prepare(`SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.account_id = ?`).bind(mb.id).first<any>();
    expect(att.size).toBe(1_200_000);
    expect(att.r2_key).toBe(`att/${mb.id}/${att.id}`);
    expect(await env.ATTACHMENTS!.get(att.r2_key)).not.toBeNull();
    // Nothing in D1 for it.
    expect(await env.DB.prepare(`SELECT attachment_id FROM attachment_blobs WHERE attachment_id = ?`).bind(att.id).first()).toBeNull();
    // Download through the route.
    const res = await api(sid, `/messages/${att.message_id}/attachments/${att.id}`);
    expect(res.status).toBe(200);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(got).toEqual(bytes);
  });
});
