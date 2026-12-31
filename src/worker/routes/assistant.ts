import { Hono } from "hono";
import type { AppEnv } from "../env";
import type { DomainRow, MessageRow } from "../db";
import { ownedAccount, ownedRow } from "../db";
import { draftEmail } from "../ai/assistant";

const assistant = new Hono<AppEnv>();

// Drafts with the domain's assistant: its instructions, its files, and the conversation at hand.
assistant.post("/draft", async (c) => {
  const db = c.env.DB;
  const b = await c.req.json<{ mailbox_id?: string; thread_id?: string; request?: string; current?: string }>().catch(() => ({}) as any);
  const request = String(b.request ?? "").slice(0, 4_000);
  const current = String(b.current ?? "").slice(0, 20_000);
  if (!b.thread_id && !request && !current) return c.json({ error: "bad_request" }, 400);

  const acc = b.mailbox_id ? await ownedAccount(db, c.get("user").id, b.mailbox_id) : null;
  if (!acc) return c.json({ error: "invalid_mailbox" }, 400);
  if (!acc.domain_id) return c.json({ error: "invalid_mailbox" }, 400);
  const domain = await db.prepare(`SELECT * FROM domains WHERE id = ? AND user_id = ?`).bind(acc.domain_id, c.get("user").id).first<DomainRow>();
  if (!domain) return c.json({ error: "invalid_mailbox" }, 400);

  let messages: MessageRow[] = [];
  if (b.thread_id) {
    const thread = await ownedRow<{ id: string; account_id: string }>(db, "threads", String(b.thread_id), c.get("user").id);
    if (!thread || thread.account_id !== acc.id) return c.json({ error: "not_found" }, 404);
    messages = (await db.prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY date ASC`).bind(thread.id).all<MessageRow>()).results;
  }

  const owner = acc.display_name || c.get("user").name || "the owner";
  try {
    const r = await draftEmail(c.env, { owner, domain, messages, request, current });
    return c.json({ text: r.text, sources: r.sources });
  } catch (e) {
    return c.json({ error: "assistant_failed", message: (e as Error).message?.slice(0, 300) }, 502);
  }
});

export default assistant;
