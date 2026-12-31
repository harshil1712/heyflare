// Attachment bytes live in R2 only; keys are deterministic so no key columns are needed.
// Deletion order is always: database rows first, then R2 objects (an orphan object is
// harmless; a row without bytes is not). Also owns the retention sweep and account wipe.
import type { Env } from "./env";
import { now, inClause, safeJson } from "./db";

/** Attachment R2 keys: inbound/sent mail under att/, draft files under drafts/. */
export const attachmentKey = (accountId: string, attachmentId: string) => `att/${accountId}/${attachmentId}`;
export const draftKey = (draftId: string, attachmentId: string) => `drafts/${draftId}/${attachmentId}`;

/** Total stored bytes allowed on one draft (base64 in the outgoing MIME must stay under ~25 MiB). */
export const DRAFT_ATTACHMENTS_MAX = 18 * 1024 * 1024;

export async function getBytes(env: Env, key: string): Promise<Uint8Array | null> {
  const obj = await env.ATTACHMENTS.get(key);
  return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
}

/** R2 delete accepts up to 1000 keys per call. */
export async function deleteR2Keys(env: Env, keys: string[]): Promise<void> {
  if (!keys.length) return;
  for (let i = 0; i < keys.length; i += 1000) {
    await env.ATTACHMENTS.delete(keys.slice(i, i + 1000)).catch((e) => {
      console.warn(JSON.stringify({ src: "blobs", message: `R2 delete failed: ${(e as Error).message}` }));
    });
  }
}

/** Remove a draft row and its stored files (delete / successful send). Rows first, then R2. */
export async function deleteDraft(env: Env, draftId: string): Promise<void> {
  // Read ids BEFORE deleting the row — the FK cascade removes the draft_attachments rows.
  const rows = await env.DB.prepare(`SELECT id FROM draft_attachments WHERE draft_id = ?`).bind(draftId).all<{ id: string }>();
  await env.DB.prepare(`DELETE FROM drafts WHERE id = ?`).bind(draftId).run();
  await deleteR2Keys(env, rows.results.map((r) => draftKey(draftId, r.id)));
}

// ---------- Thread / account deletion ----------

export async function deleteThreads(env: Env, threadIds: string[]): Promise<number> {
  if (!threadIds.length) return 0;
  const db = env.DB;
  const inc = inClause(threadIds);

  // Read attachment keys before deleting rows so the deterministic R2 keys are known.
  const atts = await db
    .prepare(`SELECT id, account_id FROM attachments WHERE thread_id IN ${inc.sql}`)
    .bind(...inc.params)
    .all<{ id: string; account_id: string }>();

  await db.batch([
    db.prepare(`DELETE FROM attachments WHERE thread_id IN ${inc.sql}`).bind(...inc.params),
    db.prepare(`DELETE FROM messages WHERE thread_id IN ${inc.sql}`).bind(...inc.params),
    db.prepare(`DELETE FROM threads WHERE id IN ${inc.sql}`).bind(...inc.params),
  ]);
  await deleteR2Keys(env, atts.results.map((a) => attachmentKey(a.account_id, a.id)));
  return threadIds.length;
}

// ---------- Retention ----------

/** Daily sweep: delete up to 500 Trash/Spam threads past each owner's deleteAfterDays. */
export async function sweepRetention(env: Env): Promise<void> {
  const db = env.DB;
  const users = await db.prepare(`SELECT id, settings_json FROM users`).all<{ id: string; settings_json: string }>();
  const dueIds: string[] = [];
  for (const u of users.results) {
    const days = Math.max(0, Math.min(3650, Number(safeJson<{ deleteAfterDays?: number }>(u.settings_json, {}).deleteAfterDays) || 0));
    if (!days) continue;
    const cutoff = now() - days * 86_400_000;
    const due = await db
      .prepare(
        `SELECT t.id FROM threads t JOIN accounts a ON a.id = t.account_id
         WHERE a.user_id = ? AND a.provider = 'domain' AND t.bucket IN ('trash', 'spam') AND t.updated_at < ?
         ORDER BY t.updated_at ASC LIMIT ?`
      )
      .bind(u.id, cutoff, 500 - dueIds.length)
      .all<{ id: string }>();
    dueIds.push(...due.results.map((r) => r.id));
    if (dueIds.length >= 500) break;
  }
  await deleteThreads(env, dueIds);
}

// ---------- Account wipe ----------

/** Delete everything tied to one mailbox: threads+messages+attachments, drafts+their files, R2 objects. */
export async function deleteAccountData(env: Env, accountId: string): Promise<void> {
  const db = env.DB;

  const attRows = await db.prepare(`SELECT id FROM attachments WHERE account_id = ?`).bind(accountId).all<{ id: string }>();
  const draftAtts = await db
    .prepare(`SELECT da.id, da.draft_id FROM draft_attachments da JOIN drafts d ON d.id = da.draft_id WHERE d.account_id = ?`)
    .bind(accountId)
    .all<{ id: string; draft_id: string }>();

  await db.batch([
    db.prepare(`DELETE FROM attachments WHERE account_id = ?`).bind(accountId),
    db.prepare(`DELETE FROM messages WHERE account_id = ?`).bind(accountId),
    db.prepare(`DELETE FROM threads WHERE account_id = ?`).bind(accountId),
    db.prepare(`DELETE FROM contacts WHERE account_id = ?`).bind(accountId),
    db.prepare(`DELETE FROM drafts WHERE account_id = ?`).bind(accountId),
    db.prepare(`DELETE FROM accounts WHERE id = ?`).bind(accountId),
  ]);

  const r2Keys = [
    ...attRows.results.map((a) => attachmentKey(accountId, a.id)),
    ...draftAtts.results.map((a) => draftKey(a.draft_id, a.id)),
  ];
  await deleteR2Keys(env, r2Keys);
}
