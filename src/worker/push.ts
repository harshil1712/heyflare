// Web Push: subscription CRUD + VAPID-authenticated pushes (the service worker shows the title).
import type { Env } from "./env";
import { uid, now } from "./db";

interface PushSubRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: number;
  last_seen_at: number;
}

export async function upsertPushSubscription(
  env: Env,
  userId: string,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  userAgent?: string | null
): Promise<void> {
  const t = now();
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
       user_agent = excluded.user_agent, last_seen_at = excluded.last_seen_at`
  )
    .bind(uid(), userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, userAgent ?? null, t, t)
    .run();
}

export async function deletePushSubscription(env: Env, userId: string, endpoint: string): Promise<boolean> {
  const r = await env.DB.prepare(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`).bind(userId, endpoint).run();
  return (r.meta.changes ?? 0) > 0;
}

/**
 * Encrypted Web Push (RFC 8291 aes128gcm + VAPID). Works with Chrome, Firefox, Android, and iOS Home Screen PWAs.
 * VAPID_PUBLIC_KEY = base64url uncompressed P-256 point; VAPID_PRIVATE_KEY = JWK `d` (see scripts/gen-vapid.mjs).
 */
async function sendPush(
  env: Env,
  sub: PushSubRow,
  message: { title: string; body: string; badge: number; url: string }
): Promise<"ok" | "gone" | "skip" | "error"> {
  const priv = env.VAPID_PRIVATE_KEY;
  const pub = env.VAPID_PUBLIC_KEY;
  if (!priv || !pub) return "skip";
  try {
    const { buildPushPayload } = await import("@block65/webcrypto-web-push");
    const payload = await buildPushPayload(
      {
        data: { title: message.title, body: message.body, badge: message.badge, url: message.url },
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
async function appBadgeCount(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM threads t JOIN accounts a ON a.id = t.account_id
       WHERE a.user_id = ? AND a.provider = 'domain' AND t.bucket = 'inbox' AND t.unread = 1 AND t.is_sent_only = 0`
    )
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Push to every one of the user's subscriptions, carrying the app badge; dead endpoints are dropped. */
async function pushToUser(env: Env, userId: string, message: { title: string; body: string; url: string }): Promise<void> {
  const subs = (await env.DB.prepare(`SELECT * FROM push_subscriptions WHERE user_id = ?`).bind(userId).all<PushSubRow>()).results;
  if (!subs.length) return;
  const badge = await appBadgeCount(env.DB, userId).catch(() => 0);
  for (const sub of subs) {
    const r = await sendPush(env, sub, { ...message, badge });
    if (r === "gone") await deletePushSubscription(env, userId, sub.endpoint);
  }
}

/** New mail in the inbox: who wrote, what about, and which domain it came to. */
export async function notifyNewMail(env: Env, userId: string, mail: { id: string; subject: string; from: string; mailbox: string }): Promise<void> {
  await pushToUser(env, userId, {
    title: mail.from || "Someone",
    body: `${mail.subject || "(no subject)"} · ${mail.mailbox.split("@")[1]}`,
    url: `/t/${mail.id}`,
  });
}

/** A scheduled send failed: one push pointing at the Drafts list. */
export async function notifySendFailed(env: Env, userId: string, subject: string): Promise<void> {
  await pushToUser(env, userId, {
    title: `Couldn't send “${(subject || "(no subject)").slice(0, 120)}”`,
    body: "The scheduled message is in Drafts.",
    url: "/drafts",
  });
}
