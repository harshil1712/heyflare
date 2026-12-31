// Inbound mail for domain mailboxes: Cloudflare Email Routing (catch-all → this Worker) → parse → ingest.
// setReject is a PERMANENT 5xx: only use it for mail we can never accept (too large, no mailbox).
// Anything else is logged and rethrown so Cloudflare answers 4xx and the sender retries.
import type { Env } from "./env";
import type { AccountRow, DomainRow } from "./db";
import { receiveMessage } from "./ingest";
import { parseInbound } from "./mime";

const MAX_RAW = 25 * 1024 * 1024;

interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

/** Resolve which mailbox should receive mail addressed to `rcpt`. */
async function resolveMailbox(db: D1Database, rcpt: string): Promise<AccountRow | null> {
  const email = rcpt.toLowerCase().trim();
  const direct = await db.prepare(`SELECT * FROM accounts WHERE provider = 'domain' AND email = ? LIMIT 1`).bind(email).first<AccountRow>();
  if (direct) return direct;
  const domain = email.split("@")[1] ?? "";
  if (!domain) return null;
  const d = await db.prepare(`SELECT * FROM domains WHERE name = ?`).bind(domain).first<DomainRow>();
  if (!d?.catch_all_account_id) return null;
  return (await db.prepare(`SELECT * FROM accounts WHERE id = ? AND provider = 'domain'`).bind(d.catch_all_account_id).first<AccountRow>()) ?? null;
}

export async function handleInboundEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const db = env.DB;
  if (message.rawSize > MAX_RAW) {
    message.setReject("552 5.3.4 Message too large");
    return;
  }
  const mailbox = await resolveMailbox(db, message.to);
  if (!mailbox) {
    message.setReject("550 5.1.1 No such mailbox");
    return;
  }
  // Transient failures must NOT setReject: log and rethrow so Cloudflare answers 4xx and
  // redelivers. The store is all-or-nothing and deduped on Message-ID, so a retry is safe.
  try {
    const parsed = await parseInbound(message.raw, message.from, message.to);
    const thread = await receiveMessage(env, mailbox, parsed);
    console.log(
      JSON.stringify({
        src: "inbound",
        mailbox: mailbox.email,
        message: `Inbound from ${parsed.from.email}: ${thread ? "stored" : "duplicate"} (${parsed.subject.slice(0, 80)})`,
      })
    );
  } catch (e) {
    console.error(
      JSON.stringify({
        src: "inbound",
        level: "error",
        mailbox: mailbox.email,
        message: `Inbound failed from ${message.from}: ${(e as Error).message}`,
      })
    );
    throw e;
  }
}
