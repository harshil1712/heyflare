// MIME parsing for inbound mail via postal-mime. ParsedMessage is everything the ingest needs.
import PostalMime from "postal-mime";
import type { Address } from "@shared/types";

export interface ParsedAttachment {
  filename: string;
  mimeType: string;
  /** Content-ID for inline parts (used to swap cid: refs to attachment URLs). */
  contentId: string;
  isInline: boolean;
  bytes: Uint8Array;
}

export interface ParsedMessage {
  /** Message-ID header, trimmed, or "" when the mail has none. */
  messageId: string;
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  /** Reply-To when it names one address, else "". */
  replyTo: string;
  subject: string;
  date: number;
  inReplyTo: string;
  references: string;
  listUnsubscribe: string;
  text: string;
  html: string;
  attachments: ParsedAttachment[];
}

function addressOf(a: { address?: string; name?: string } | undefined): Address {
  return { email: (a?.address ?? "").trim().toLowerCase(), name: (a?.name ?? "").trim() };
}

function headerValue(headers: { key?: string; value?: string }[] | undefined, key: string): string {
  const h = headers?.find((x) => (x.key ?? "").toLowerCase() === key)?.value ?? "";
  return typeof h === "string" ? h.trim() : "";
}

export async function parseInbound(
  raw: ReadableStream<Uint8Array> | string,
  envelopeFrom: string,
  envelopeTo: string
): Promise<ParsedMessage> {
  const m = await PostalMime.parse(raw);

  const to = (m.to ?? []).map(addressOf).filter((a) => a.email);
  // Some senders emit no To header at all; fall back to the envelope recipient.
  if (!to.length && envelopeTo) to.push({ email: envelopeTo.trim().toLowerCase(), name: "" });

  const from = m.from?.address ? addressOf(m.from) : { email: envelopeFrom.trim().toLowerCase(), name: "" };
  const date = m.date ? Date.parse(m.date) : NaN;

  return {
    messageId: (m.messageId ?? "").trim(),
    from,
    to,
    cc: (m.cc ?? []).map(addressOf).filter((a) => a.email),
    bcc: (m.bcc ?? []).map(addressOf).filter((a) => a.email),
    replyTo: m.replyTo?.[0] ? addressOf(m.replyTo[0]).email : "",
    subject: (m.subject ?? "").trim(),
    date: Number.isNaN(date) ? Date.now() : date,
    inReplyTo: (m.inReplyTo ?? "").trim(),
    references: (m.references ?? "").trim(),
    listUnsubscribe: headerValue(m.headers, "list-unsubscribe"),
    text: m.text ?? "",
    html: m.html ?? "",
    attachments: (m.attachments ?? []).map((a, i) => {
      const contentId = (a.contentId ?? "").replace(/[<>]/g, "").trim();
      return {
        filename: a.filename || (contentId ? `inline-${contentId}` : `attachment-${i + 1}`),
        mimeType: a.mimeType || "application/octet-stream",
        contentId,
        isInline: a.disposition === "inline" || (!!contentId && a.disposition !== "attachment"),
        bytes: a.content instanceof Uint8Array ? a.content : new Uint8Array(a.content as ArrayBuffer),
      };
    }),
  };
}

export interface OutgoingAttachment {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

export function stripSubjectPrefixes(subject: string): string {
  let s = (subject ?? "").trim();
  // Strip repeated Re:/Fwd:/FW:/AW:/SV: etc.
  for (;;) {
    const next = s.replace(/^((re|fwd?|fw|aw|sv|vs|tr|wg)\s*(\[\d+\])?\s*:\s*)/i, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}
