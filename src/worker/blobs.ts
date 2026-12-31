// Attachment blobs: small ones stay in D1; >900 KB go to R2 with a D1 pointer.
// Lazy copy-on-read migrates old large D1 blobs. Retention sweep deletes aged Trash / Spam.
import type { Env } from "./env";
import type { AttachmentRow, DraftAttachmentRow } from "./db";
import { now, inClause } from "./db";

/** Bytes above this size are stored in R2 (when the ATTACHMENTS binding exists). */
export const R2_THRESHOLD = 900 * 1024;

export function attachmentR2Key(accountId: string, attachmentId: string): string {
  return `att/${accountId}/${attachmentId}`;
}

export function normalizeBlob(raw: unknown): Uint8Array | null {
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (Array.isArray(raw)) return Uint8Array.from(raw as number[]);
  return null;
}

/**
 * Decide where to put a new inbound blob. Caller inserts the attachment row with `r2_key` when set.
 * With no R2 binding a blob over the D1-friendly size is dropped (metadata row stays) — better a
 * listed-but-empty attachment than a lost message.
 */
export async function putAttachmentBlob(
  env: Env,
  accountId: string,
  attachmentId: string,
  data: Uint8Array | ArrayBuffer
): Promise<{ r2Key: string | null; storeInD1: boolean }> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength > R2_THRESHOLD) {
    if (env.ATTACHMENTS) {
      const key = attachmentR2Key(accountId, attachmentId);
      await env.ATTACHMENTS.put(key, bytes);
      return { r2Key: key, storeInD1: false };
    }
    console.warn(`Attachment ${attachmentId} is ${bytes.byteLength} bytes and no ATTACHMENTS bucket is bound; bytes not stored`);
    return { r2Key: null, storeInD1: false };
  }
  return { r2Key: null, storeInD1: true };
}

/**
 * Load attachment bytes for the serve path. If a large blob is still only in D1, copy it to R2
 * (when bound) and drop the D1 row — lazy migration for pre-tiered mail.
 */
export async function loadAttachmentBytes(env: Env, att: AttachmentRow & { r2_key?: string | null }): Promise<Uint8Array | null> {
  const db = env.DB;
  if (att.r2_key && env.ATTACHMENTS) {
    const obj = await env.ATTACHMENTS.get(att.r2_key);
    if (obj) return new Uint8Array(await obj.arrayBuffer());
  }

  const row = await db.prepare(`SELECT data FROM attachment_blobs WHERE attachment_id = ?`).bind(att.id).first<{ data: unknown }>();
  const bytes = normalizeBlob(row?.data);
  if (!bytes) return null;

  if (bytes.byteLength > R2_THRESHOLD && env.ATTACHMENTS) {
    const key = att.r2_key || attachmentR2Key(att.account_id, att.id);
    try {
      await env.ATTACHMENTS.put(key, bytes);
      await db.batch([
        db.prepare(`UPDATE attachments SET r2_key = ? WHERE id = ?`).bind(key, att.id),
        db.prepare(`DELETE FROM attachment_blobs WHERE attachment_id = ?`).bind(att.id),
      ]);
    } catch {
      // Still serve from D1 if migration fails.
    }
  }
  return bytes;
}

/** Best-effort R2 deletes for attachment keys (mailbox wipe / retention). */
export async function deleteR2Keys(env: Env, keys: string[]): Promise<void> {
  if (!env.ATTACHMENTS || !keys.length) return;
  await Promise.all(keys.map((k) => env.ATTACHMENTS!.delete(k).catch(() => {})));
}

// ---------- Draft attachments ----------

export const draftR2Key = (draftId: string, attachmentId: string) => `drafts/${draftId}/${attachmentId}`;

/** Total stored bytes allowed on one draft (base64 in the outgoing MIME must stay under ~25 MiB). */
export const DRAFT_ATTACHMENTS_MAX = 18 * 1024 * 1024;

/** Store one draft attachment's bytes: R2 when bound, else the row's `data` column. */
export async function putDraftAttachment(env: Env, draftId: string, attachmentId: string, bytes: Uint8Array): Promise<{ r2_key: string | null; data: Uint8Array | null }> {
  if (env.ATTACHMENTS) {
    const key = draftR2Key(draftId, attachmentId);
    await env.ATTACHMENTS.put(key, bytes);
    return { r2_key: key, data: null };
  }
  return { r2_key: null, data: bytes };
}

export async function loadDraftAttachmentBytes(env: Env, att: DraftAttachmentRow): Promise<Uint8Array | null> {
  if (att.r2_key && env.ATTACHMENTS) {
    const obj = await env.ATTACHMENTS.get(att.r2_key);
    if (obj) return new Uint8Array(await obj.arrayBuffer());
    return null;
  }
  return normalizeBlob(att.data);
}

/** r2_keys of a draft's files. Read these BEFORE deleting the draft row — the FK cascade removes the rows. */
export async function draftAttachmentR2Keys(env: Env, draftId: string): Promise<string[]> {
  const rows = await env.DB.prepare(`SELECT r2_key FROM draft_attachments WHERE draft_id = ? AND r2_key IS NOT NULL`).bind(draftId).all<{ r2_key: string }>();
  return rows.results.map((r) => r.r2_key);
}

/** Remove all of a draft's stored files (delete / successful send). */
export async function deleteDraftAttachments(env: Env, draftId: string): Promise<void> {
  const db = env.DB;
  const rows = await db.prepare(`SELECT r2_key FROM draft_attachments WHERE draft_id = ? AND r2_key IS NOT NULL`).bind(draftId).all<{ r2_key: string }>();
  await deleteR2Keys(env, rows.results.map((r) => r.r2_key));
  await db.prepare(`DELETE FROM draft_attachments WHERE draft_id = ?`).bind(draftId).run();
}

// ---------- Retention ----------

/** Days to keep Trash and Spam threads (0/unset = keep forever). */
export function deleteAfterDays(json: string | null | undefined): number {
  let s: { deleteAfterDays?: number } = {};
  try {
    s = JSON.parse(json || "{}") as typeof s;
  } catch {
    /* ignore */
  }
  return Math.max(0, Math.min(3650, Number(s.deleteAfterDays) || 0));
}

/** Delete aged Trash and Spam threads for every owner who set `deleteAfterDays`. */
export async function sweepRetention(env: Env): Promise<{ deletedThreads: number }> {
  const db = env.DB;
  const users = await db.prepare(`SELECT id, settings_json FROM users`).all<{ id: string; settings_json: string }>();
  let deletedThreads = 0;
  const t = now();
  const CAP = 1000;

  for (const u of users.results) {
    const days = deleteAfterDays(u.settings_json);
    if (!days) continue;
    const cutoff = t - days * 86_400_000;
    // Loop until nothing old is left rather than only doing a page a day.
    while (deletedThreads < CAP) {
      const threads = await db
        .prepare(
          `SELECT t.id FROM threads t
           JOIN accounts a ON a.id = t.account_id
           WHERE a.user_id = ? AND a.provider = 'domain' AND t.bucket IN ('trash', 'spam') AND t.updated_at < ? AND t.merged_into IS NULL
           LIMIT 100`
        )
        .bind(u.id, cutoff)
        .all<{ id: string }>();
      if (!threads.results.length) break;
      deletedThreads += await deleteThreadsCascade(env, threads.results.map((r) => r.id));
    }
    if (deletedThreads >= CAP) break;
  }
  return { deletedThreads };
}

export async function deleteThreadsCascade(env: Env, threadIds: string[]): Promise<number> {
  if (!threadIds.length) return 0;
  const db = env.DB;
  const inc = inClause(threadIds);
  const ph = inc.sql;

  const atts = await db
    .prepare(`SELECT id, r2_key FROM attachments WHERE thread_id IN (${ph})`)
    .bind(...inc.params)
    .all<{ id: string; r2_key: string | null }>();
  const r2Keys = atts.results.map((a) => a.r2_key).filter((k): k is string => !!k);
  await deleteR2Keys(env, r2Keys);

  await db.batch([
    db.prepare(`DELETE FROM attachment_blobs WHERE attachment_id IN (SELECT id FROM attachments WHERE thread_id IN ${ph})`).bind(...inc.params),
    db.prepare(`DELETE FROM attachments WHERE thread_id IN ${ph}`).bind(...inc.params),
    db.prepare(`DELETE FROM messages WHERE thread_id IN ${ph}`).bind(...inc.params),
    db.prepare(`DELETE FROM threads WHERE id IN ${ph}`).bind(...inc.params),
  ]);
  return threadIds.length;
}
