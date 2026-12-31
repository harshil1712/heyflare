import { Hono, type Context } from "hono";
import type { AppEnv } from "../env";
import type { AccountRow } from "../db";
import { toMailbox } from "../db";
import { deleteAccountData } from "./domains";

const mailboxes = new Hono<AppEnv>();

async function ownMailbox(c: Context<AppEnv>, id: string): Promise<AccountRow | null> {
  return (
    (await c.env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND user_id = ? AND provider = 'domain'`).bind(id, c.get("user").id).first<AccountRow>()) ?? null
  );
}

mailboxes.get("/", async (c) => {
  const rows = await c.env.DB.prepare(`SELECT * FROM accounts WHERE user_id = ? AND provider = 'domain' ORDER BY created_at ASC`).bind(c.get("user").id).all<AccountRow>();
  return c.json(rows.results.map(toMailbox));
});

mailboxes.patch("/:id", async (c) => {
  const acc = await ownMailbox(c, c.req.param("id"));
  if (!acc) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json<{ signature?: string; display_name?: string }>().catch(() => ({}) as any);
  const signature = typeof body.signature === "string" ? body.signature.slice(0, 20_000) : acc.signature;
  const dn = typeof body.display_name === "string" ? body.display_name.trim().slice(0, 100) : acc.display_name;
  await c.env.DB.prepare(`UPDATE accounts SET signature = ?, display_name = ? WHERE id = ?`).bind(signature, dn, acc.id).run();
  return c.json(toMailbox({ ...acc, signature, display_name: dn }));
});

mailboxes.delete("/:id", async (c) => {
  const acc = await ownMailbox(c, c.req.param("id"));
  if (!acc) return c.json({ error: "not_found" }, 404);
  await deleteAccountData(c.env.DB, acc.id, { env: c.env });
  return c.json({ ok: true });
});

export default mailboxes;
