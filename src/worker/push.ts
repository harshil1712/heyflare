// Web Push: subscription CRUD + VAPID-authenticated pushes (the service worker shows the title).
import type { Env } from "./env";
import { uid, now, domainAccountIds, inClause } from "./db";

export interface PushSubRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: number;
  last_seen_at: number;
}

export interface NotifyThread {
  id: string;
  subject: string;
  last_from_email: string;
  last_from_name: string;
}

function senderLabel(t: Pick<NotifyThread, "last_from_email" | "last_from_name">): string {
  return (t.last_from_name || "").trim() || (t.last_from_email || "").trim() || "Someone";
}

export async function upsertPushSubscription(
  env: Env,
  userId: string,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  userAgent?: string | null
): Promise<PushSubRow> {
  const t = now();
  const existing = await env.DB.prepare(`SELECT * FROM push_subscriptions WHERE endpoint = ?`).bind(sub.endpoint).first<PushSubRow>();
  if (existing) {
    await env.DB.prepare(`UPDATE push_subscriptions SET user_id = ?, p256dh = ?, auth = ?, user_agent = ?, last_seen_at = ? WHERE id = ?`)
      .bind(userId, sub.keys.p256dh, sub.keys.auth, userAgent ?? null, t, existing.id)
      .run();
    return { ...existing, user_id: userId, p256dh: sub.keys.p256dh, auth: sub.keys.auth, last_seen_at: t };
  }
  const row: PushSubRow = {
    id: uid(),
    user_id: userId,
    endpoint: sub.endpoint,
    p256dh: sub.keys.p256dh,
    auth: sub.keys.auth,
    user_agent: userAgent ?? null,
    created_at: t,
    last_seen_at: t,
  };
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(row.id, row.user_id, row.endpoint, row.p256dh, row.auth, row.user_agent, row.created_at, row.last_seen_at)
    .run();
  return row;
}

export async function deletePushSubscription(env: Env, userId: string, endpoint: string): Promise<boolean> {
  const r = await env.DB.prepare(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`).bind(userId, endpoint).run();
  return (r.meta.changes ?? 0) > 0;
}

export async function listPushSubscriptions(env: Env, userId: string): Promise<PushSubRow[]> {
  return (await env.DB.prepare(`SELECT * FROM push_subscriptions WHERE user_id = ?`).bind(userId).all<PushSubRow>()).results;
}

export type WebPushMessage = {
  title: string;
  body: string;
  data?: Record<string, string>;
  /** Home-screen icon badge count (iOS/Android PWA Badging API). */
  badge?: number;
};

/**
 * Encrypted Web Push (RFC 8291 aes128gcm + VAPID). Works with Chrome, Firefox, Android, and iOS Home Screen PWAs.
 * VAPID_PUBLIC_KEY = base64url uncompressed P-256 point; VAPID_PRIVATE_KEY = JWK `d` (see scripts/gen-vapid.mjs).
 */
export async function sendPush(
  env: Env,
  sub: PushSubRow,
  message: WebPushMessage = { title: "New mail", body: "Something new landed in your inbox", data: { url: "/" } }
): Promise<"ok" | "gone" | "skip" | "error"> {
  const priv = env.VAPID_PRIVATE_KEY;
  const pub = env.VAPID_PUBLIC_KEY;
  if (!priv || !pub) return "skip";
  try {
    const { buildPushPayload } = await import("@block65/webcrypto-web-push");
    const payload = await buildPushPayload(
      {
        data: {
          title: message.title,
          body: message.body,
          badge: message.badge ?? 0,
          data: message.data ?? { url: "/" },
        },
        options: { ttl: 86400, urgency: "high" },
      },
      { endpoint: sub.endpoint, expirationTime: null, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      {
        subject: env.VAPID_SUBJECT || "mailto:owner@heyflare.local",
        publicKey: pub,
        privateKey: priv,
      }
    );
    const res = await fetch(sub.endpoint, payload);
    if (res.status === 404 || res.status === 410) return "gone";
    if (!res.ok) return "error";
    return "ok";
  } catch {
    return "error";
  }
}

/** Unread inbox threads across the user's domain mailboxes — the home-screen badge count. */
export async function appBadgeCount(db: D1Database, userId: string): Promise<number> {
  const ids = await domainAccountIds(db, userId);
  if (!ids.length) return 0;
  const sc = inClause(ids);
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM threads WHERE account_id IN ${sc.sql} AND bucket = 'inbox' AND unread = 1 AND is_sent_only = 0 AND merged_into IS NULL`)
    .bind(...sc.params)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Push a message to every one of the user's subscriptions; dead endpoints are dropped. */
async function pushAll(env: Env, userId: string, message: WebPushMessage): Promise<number> {
  const subs = await listPushSubscriptions(env, userId);
  let sent = 0;
  for (const sub of subs) {
    const r = await sendPush(env, sub, message);
    if (r === "gone") await deletePushSubscription(env, userId, sub.endpoint);
    else if (r === "ok") sent++;
  }
  return sent;
}

/**
 * After ingest: notify the mailbox owner about threads that got an incoming message and ended up
 * unread in the inbox — new threads and replies alike. No cooldown: every delivery notifies once.
 * title = sender name or email; body = `<subject> · <domain>`; several at once collapse to one push.
 */
export async function notifyNewMail(env: Env, userId: string, threads: NotifyThread[], domain: string): Promise<{ attempted: number; notified_threads: number }> {
  if (!threads.length) return { attempted: 0, notified_threads: 0 };
  const subs = await listPushSubscriptions(env, userId);
  if (!subs.length) return { attempted: 0, notified_threads: 0 };

  const first = threads[0];
  const title = threads.length === 1 ? senderLabel(first) : `${threads.length} new messages`;
  const body = threads.length === 1 ? `${first.subject || "(no subject)"} · ${domain}` : threads.map((t) => senderLabel(t)).join(", ");
  const badge = await appBadgeCount(env.DB, userId).catch(() => 0);
  const message: WebPushMessage = { title, body, badge, data: { url: `/t/${first.id}`, badge: String(badge) } };

  let attempted = 0;
  for (const sub of subs) {
    const r = await sendPush(env, sub, message);
    if (r === "gone") {
      await deletePushSubscription(env, userId, sub.endpoint);
      continue;
    }
    if (r === "ok") attempted++;
  }
  return { attempted, notified_threads: threads.length };
}

/** A scheduled send failed: one push pointing at the Drafts list. */
export async function notifySendFailed(env: Env, userId: string, subject: string): Promise<void> {
  const badge = await appBadgeCount(env.DB, userId).catch(() => 0);
  await pushAll(env, userId, {
    title: `Couldn't send “${(subject || "(no subject)").slice(0, 120)}”`,
    body: "The scheduled message is in Drafts.",
    badge,
    data: { url: "/drafts", badge: String(badge) },
  });
}
