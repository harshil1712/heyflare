import { Hono } from "hono";
import type { AppEnv } from "../env";
import type { LabelRow } from "../db";
import { uid, now, toLabel } from "../db";

const labels = new Hono<AppEnv>();

const MAX_LABELS = 20;
const NAME_MAX = 40;
const DESC_MAX = 300;

labels.post("/", async (c) => {
  const db = c.env.DB;
  const user = c.get("user");
  const body = await c.req.json<{ name?: string; description?: string }>().catch(() => ({}) as any);
  const name = (body.name ?? "").trim().slice(0, NAME_MAX);
  if (!name) return c.json({ error: "name_required" }, 400);
  const n = (await db.prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) + 1 AS next FROM labels WHERE user_id = ?`).bind(user.id).first<{ n: number; next: number }>())!;
  if (n.n >= MAX_LABELS) return c.json({ error: "too_many_labels" }, 400);
  const dup = await db.prepare(`SELECT id FROM labels WHERE user_id = ? AND name = ? COLLATE NOCASE`).bind(user.id, name).first();
  if (dup) return c.json({ error: "label_exists" }, 409);
  const id = uid();
  await db.prepare(`INSERT INTO labels (id, user_id, name, description, position, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(id, user.id, name, String(body.description ?? "").slice(0, DESC_MAX), n.next, now())
    .run();
  const row = await db.prepare(`SELECT * FROM labels WHERE id = ?`).bind(id).first<LabelRow>();
  return c.json(toLabel(row!));
});

async function ownedLabel(db: D1Database, userId: string, id: string): Promise<LabelRow | null> {
  return (await db.prepare(`SELECT * FROM labels WHERE id = ? AND user_id = ?`).bind(id, userId).first<LabelRow>()) ?? null;
}

labels.patch("/:id", async (c) => {
  const db = c.env.DB;
  const row = await ownedLabel(db, c.get("user").id, c.req.param("id"));
  if (!row) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json<{ name?: string; description?: string }>().catch(() => ({}) as any);
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, NAME_MAX) : row.name;
  if (name !== row.name) {
    const dup = await db.prepare(`SELECT id FROM labels WHERE user_id = ? AND name = ? COLLATE NOCASE AND id <> ?`).bind(row.user_id, name, row.id).first();
    if (dup) return c.json({ error: "label_exists" }, 409);
  }
  const description = typeof body.description === "string" ? body.description.slice(0, DESC_MAX) : row.description;
  await db.prepare(`UPDATE labels SET name = ?, description = ? WHERE id = ?`).bind(name, description, row.id).run();
  return c.json(toLabel({ ...row, name, description }));
});

labels.delete("/:id", async (c) => {
  const db = c.env.DB;
  const row = await ownedLabel(db, c.get("user").id, c.req.param("id"));
  if (!row) return c.json({ error: "not_found" }, 404);
  await db.batch([
    db.prepare(`UPDATE threads SET label_id = NULL, label_source = NULL, updated_at = ? WHERE label_id = ?`).bind(now(), row.id),
    db.prepare(`DELETE FROM labels WHERE id = ?`).bind(row.id),
  ]);
  return c.json({ ok: true });
});

export default labels;
