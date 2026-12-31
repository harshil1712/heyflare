import { Hono } from "hono";
import type { AppEnv } from "../env";
import type { ContactRow } from "../db";
import type { ContactsSuggestResponse } from "@shared/types";
import { inClause } from "../db";

const contacts = new Hono<AppEnv>();

/**
 * Autocomplete for composing: addresses the owner has corresponded with, deduped by email across
 * the mailboxes in scope. Blocked senders never suggest.
 */
contacts.get("/suggest", async (c) => {
  const db = c.env.DB;
  const ids: string[] = c.get("accountIds") ?? [];
  const sc = inClause(ids);
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  if (!ids.length) return c.json({ contacts: [] });
  const like = `%${q}%`;
  const rows = await db
    .prepare(
      `SELECT email, MAX(name) AS name, MAX(last_seen_at) AS last_seen_at FROM contacts
       WHERE account_id IN ${sc.sql} AND screen_status <> 'blocked' ${q ? "AND (email LIKE ? OR name LIKE ?)" : ""}
       GROUP BY email ORDER BY last_seen_at DESC LIMIT 10`
    )
    .bind(...sc.params, ...(q ? [like, like] : []))
    .all<{ email: string; name: string }>();
  const out: ContactsSuggestResponse = { contacts: rows.results.map((r) => ({ email: r.email, name: r.name ?? "" })) };
  return c.json(out);
});

export default contacts;
