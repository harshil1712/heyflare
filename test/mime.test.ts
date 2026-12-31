import { describe, it, expect } from "vitest";
import { parseInbound } from "../src/worker/mime";

const mail = (...lines: string[]) => lines.join("\r\n");

describe("parseInbound", () => {
  it("falls back to the envelope and to now when headers are missing or unreadable", async () => {
    const before = Date.now();
    const p = await parseInbound(mail("Date: not a date", "Subject: hi", "", "body"), "Bounce@X.com", "Me@Example.com");
    expect(p.from).toEqual({ email: "bounce@x.com", name: "" });
    expect(p.to).toEqual([{ email: "me@example.com", name: "" }]);
    expect(p.date).toBeGreaterThanOrEqual(before);
  });

  it("treats a part with a Content-ID as inline unless it says attachment", async () => {
    const part = (headers: string[]) => ["--B", "Content-Type: image/png", ...headers, "", "x"];
    const p = await parseInbound(
      mail(
        "From: a@x.com", "To: me@example.com", 'Content-Type: multipart/mixed; boundary="B"', "",
        ...part(["Content-ID: <logo>"]),
        ...part(["Content-ID: <doc>", 'Content-Disposition: attachment; filename="doc.png"']),
        "--B--"
      ),
      "a@x.com",
      "me@example.com"
    );
    expect(p.attachments.map((a) => [a.filename, a.contentId, a.isInline])).toEqual([["inline-logo", "logo", true], ["doc.png", "doc", false]]);
  });
});
