import { Hono } from "hono";
import type { AppEnv } from "../env";
import type { ContactsSuggestResponse } from "@shared/types";
import { inClause, senderStatuses } from "../db";

const contacts = new Hono<AppEnv>();

/**
 * Autocomplete for composing: addresses the owner has corresponded with, deduped by email across
 * the mailboxes in scope. Blocked senders never suggest — the decision is owner-wide, so filter
 * after grouping (the per-row screen_status only says what one mailbox saw).
 */
contacts.get("/suggest", async (c) => {
  const db = c.env.DB;
  const ids: string[] = c.get("accountIds");
  const sc = inClause(ids);
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  if (!ids.length) return c.json({ contacts: [] });
  // instr, not LIKE: D1 rejects LIKE patterns over 50 bytes.
  const rows = await db
    .prepare(
      `SELECT email, MAX(name) AS name, MAX(last_seen_at) AS last_seen_at FROM contacts
       WHERE account_id IN ${sc.sql} ${q ? "AND (instr(LOWER(email), ?) > 0 OR instr(LOWER(name), ?) > 0)" : ""}
       GROUP BY email ORDER BY last_seen_at DESC LIMIT 30`
    )
    .bind(...sc.params, ...(q ? [q, q] : []))
    .all<{ email: string; name: string }>();
  const blocked = await senderStatuses(db, c.get("user").id, rows.results.map((r) => r.email));
  const out: ContactsSuggestResponse = { contacts: rows.results.filter((r) => blocked.get(r.email) !== "blocked").slice(0, 10).map((r) => ({ email: r.email, name: r.name ?? "" })) };
  return c.json(out);
});

export default contacts;
