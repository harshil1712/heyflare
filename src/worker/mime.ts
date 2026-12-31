import { Buffer } from "node:buffer";
import type { Address } from "@shared/types";

export interface ParsedAttachment {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
  contentId: string;
  isInline: boolean;
  /** Raw bytes, when the message arrived through the inbound email handler or a local send. */
  blob?: ArrayBuffer;
}

export interface ParsedMessage {
  /** Unique per mailbox: the Message-ID header for inbound mail and local sent copies. */
  externalId: string;
  threadId: string;
  snippet: string;
  sizeEstimate: number;
  headers: Record<string, string>;
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: string;
  subject: string;
  date: number;
  messageId: string;
  inReplyTo: string;
  references: string;
  listUnsubscribe: string;
  listId: string;
  precedence: string;
  autoSubmitted: string;
  isFromMe: boolean;
  unread: boolean;
  text: string;
  html: string;
  attachments: ParsedAttachment[];
}

export function b64Encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

// ---------- RFC 2047 decode ----------
export function decodeRfc2047(s: string): string {
  if (!s || !/=\?[^?]+\?[BbQq]\?[^?]*\?=/.test(s)) return s;
  return s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, cs: string, enc: string, txt: string) => {
    try {
      if (enc.toUpperCase() === "B") {
        return new TextDecoder(cs.toLowerCase()).decode(Buffer.from(txt, "base64"));
      }
      const bytes: number[] = [];
      for (let i = 0; i < txt.length; i++) {
        const ch = txt[i];
        if (ch === "_") bytes.push(32);
        else if (ch === "=" && i + 2 < txt.length + 1) {
          bytes.push(parseInt(txt.substr(i + 1, 2), 16));
          i += 2;
        } else bytes.push(ch.charCodeAt(0));
      }
      return new TextDecoder(cs.toLowerCase()).decode(new Uint8Array(bytes));
    } catch {
      return txt;
    }
  });
}

// ---------- Address parsing ----------
export function parseAddressList(input: string): Address[] {
  const out: Address[] = [];
  if (!input) return out;
  const s = decodeRfc2047(input);
  // Split on commas that are outside quotes and angle brackets.
  const items: string[] = [];
  let cur = "";
  let inQuote = false;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' && s[i - 1] !== "\\") inQuote = !inQuote;
    else if (!inQuote && ch === "<") depth++;
    else if (!inQuote && ch === ">") depth = Math.max(0, depth - 1);
    if (ch === "," && !inQuote && depth === 0) {
      items.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) items.push(cur);
  for (const raw of items) {
    const item = raw.trim();
    if (!item) continue;
    const m = item.match(/^(.*?)<([^>]+)>\s*$/);
    let name = "";
    let email = "";
    if (m) {
      name = m[1].trim();
      email = m[2].trim();
    } else {
      email = item.replace(/^mailto:/i, "").trim();
    }
    name = name.replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"').trim();
    email = email.toLowerCase().replace(/^<|>$/g, "");
    if (!email) continue;
    out.push({ email, name });
  }
  return out;
}

export function parseAddress(input: string): Address {
  return parseAddressList(input)[0] ?? { email: "", name: "" };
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

// ---------- Outbound attachments (draft-stored files base64'd into the provider payload) ----------
export interface OutgoingAttachment {
  filename: string;
  mime_type: string;
  data_base64: string;
}
