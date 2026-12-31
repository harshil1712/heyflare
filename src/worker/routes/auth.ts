import { Hono } from "hono";
import type { AppEnv } from "../env";
import type { UserRow } from "../db";
import { uid, now, toUser } from "../db";
import { hashPassword, verifyPassword, createSession, destroySession } from "../auth";
import { verifyTotp, matchRecoveryCode } from "../totp";
import { DEFAULT_LABELS } from "../ai/triage";

const auth = new Hono<AppEnv>();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_HITS = 10;

function clientIp(c: { req: { header: (n: string) => string | undefined } }): string {
  return (c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "unknown").slice(0, 128);
}

/** Increment a D1-backed counter; returns whether the key is still within the allowed window budget. */
async function rateLimitHit(db: D1Database, key: string, t: number): Promise<{ allowed: boolean }> {
  const row = await db.prepare(`SELECT hits, window_start FROM login_rate_limits WHERE key = ?`).bind(key).first<{ hits: number; window_start: number }>();
  if (!row || t - row.window_start >= LOGIN_WINDOW_MS) {
    await db.prepare(`INSERT INTO login_rate_limits (key, hits, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET hits = 1, window_start = excluded.window_start`).bind(key, t).run();
    return { allowed: true };
  }
  if (row.hits >= LOGIN_MAX_HITS) return { allowed: false };
  await db.prepare(`UPDATE login_rate_limits SET hits = hits + 1 WHERE key = ?`).bind(key).run();
  return { allowed: true };
}

async function clearLoginLimits(db: D1Database, ip: string, email: string) {
  await db.batch([
    db.prepare(`DELETE FROM login_rate_limits WHERE key = ?`).bind(`ip:${ip}`),
    db.prepare(`DELETE FROM login_rate_limits WHERE key = ?`).bind(`email:${email}`),
  ]);
}

async function userCount(db: D1Database): Promise<number> {
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>();
  return r?.n ?? 0;
}

// Single-owner instance: /auth/status tells the client whether first-run setup is still needed.
auth.get("/status", async (c) => {
  const n = await userCount(c.env.DB);
  return c.json({ setup_required: n === 0 });
});

// One-time setup: creates the sole owner. Disabled forever once a user exists.
auth.post("/setup", async (c) => {
  const body = await c.req.json<{ email?: string; name?: string; password?: string }>().catch(() => ({}) as any);
  const email = (body.email ?? "").trim().toLowerCase();
  const name = (body.name ?? "").trim();
  const password = body.password ?? "";
  if (!EMAIL_RE.test(email)) return c.json({ error: "invalid_email" }, 400);
  if (password.length < 8) return c.json({ error: "password_too_short" }, 400);
  const db = c.env.DB;
  if ((await userCount(db)) > 0) return c.json({ error: "setup_done" }, 403);

  const user: UserRow = {
    id: uid(),
    email,
    name: name || email.split("@")[0],
    password_hash: await hashPassword(password),
    role: "owner",
    disabled: 0,
    settings_json: "{}",
    created_at: now(),
    last_login_at: now(),
  };
  await db
    .prepare(`INSERT INTO users (id, email, name, password_hash, role, disabled, settings_json, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, 0, '{}', ?, ?)`)
    .bind(user.id, user.email, user.name, user.password_hash, user.role, user.created_at, user.last_login_at)
    .run();
  // First-run defaults: the starter label set the classifier files into.
  const t = now();
  await db.batch(
    DEFAULT_LABELS.map((l, i) => db.prepare(`INSERT INTO labels (id, user_id, name, description, position, created_at) VALUES (?, ?, ?, ?, ?, ?)`).bind(uid(), user.id, l.name, l.description, i, t))
  );
  await createSession(c, user.id);
  return c.json({ user: toUser(user) });
});

auth.post("/login", async (c) => {
  const body = await c.req.json<{ email?: string; password?: string }>().catch(() => ({}) as any);
  const email = (body.email ?? "").trim().toLowerCase();
  const password = body.password ?? "";
  const ip = clientIp(c);
  const t = now();
  const db = c.env.DB;

  const ipLimit = await rateLimitHit(db, `ip:${ip}`, t);
  const emailLimit = email ? await rateLimitHit(db, `email:${email}`, t) : { allowed: true };
  if (!ipLimit.allowed || !emailLimit.allowed) return c.json({ error: "too_many_attempts" }, 429);

  const user = await db.prepare(`SELECT * FROM users WHERE email = ?`).bind(email).first<UserRow>();
  if (!user || !(await verifyPassword(password, user.password_hash))) return c.json({ error: "invalid_credentials" }, 401);
  if (user.totp_enabled) {
    // Second factor required: hand out a short-lived ticket instead of a session.
    const ticket = uid() + uid().replace(/-/g, "");
    await db.batch([
      db.prepare(`DELETE FROM mfa_tickets WHERE expires_at < ?`).bind(t),
      db.prepare(`INSERT INTO mfa_tickets (id, user_id, attempts, created_at, expires_at) VALUES (?, ?, 0, ?, ?)`).bind(ticket, user.id, t, t + 5 * 60_000),
    ]);
    return c.json({ mfa_required: true, ticket });
  }
  await clearLoginLimits(db, ip, email);
  await db.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(t, user.id).run();
  await createSession(c, user.id);
  return c.json({ user: toUser(user) });
});

const MFA_MAX_ATTEMPTS = 6;

auth.post("/login/2fa", async (c) => {
  const db = c.env.DB;
  const body = await c.req.json<{ ticket?: string; code?: string }>().catch(() => ({}) as any);
  const t = now();
  const ticket = await db
    .prepare(`SELECT * FROM mfa_tickets WHERE id = ? AND expires_at > ?`)
    .bind(body.ticket ?? "", t)
    .first<{ id: string; user_id: string; attempts: number }>();
  if (!ticket) return c.json({ error: "mfa_ticket_expired" }, 401);
  if (ticket.attempts >= MFA_MAX_ATTEMPTS) {
    await db.prepare(`DELETE FROM mfa_tickets WHERE id = ?`).bind(ticket.id).run();
    return c.json({ error: "mfa_too_many_attempts" }, 429);
  }
  const user = await db.prepare(`SELECT * FROM users WHERE id = ?`).bind(ticket.user_id).first<UserRow>();
  if (!user || !user.totp_enabled || !user.totp_secret) return c.json({ error: "mfa_ticket_expired" }, 401);
  const code = (body.code ?? "").trim();
  let ok = await verifyTotp(user.totp_secret, code);
  if (!ok) {
    const list = JSON.parse(user.recovery_codes_json || "[]") as string[];
    const idx = await matchRecoveryCode(code, list);
    if (idx >= 0) {
      list.splice(idx, 1);
      await db.prepare(`UPDATE users SET recovery_codes_json = ? WHERE id = ?`).bind(JSON.stringify(list), user.id).run();
      ok = true;
    }
  }
  if (!ok) {
    await db.prepare(`UPDATE mfa_tickets SET attempts = attempts + 1 WHERE id = ?`).bind(ticket.id).run();
    return c.json({ error: "invalid_code", attempts_left: MFA_MAX_ATTEMPTS - ticket.attempts - 1 }, 401);
  }
  await db.batch([
    db.prepare(`DELETE FROM mfa_tickets WHERE id = ?`).bind(ticket.id),
    db.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(t, user.id),
  ]);
  await createSession(c, user.id);
  return c.json({ user: toUser(user) });
});

auth.post("/logout", async (c) => {
  await destroySession(c);
  return c.json({ ok: true });
});

/** Where this deployment lives, as the browser sees it (localhost wins over APP_URL in dev). */
export function appOrigin(c: any): string {
  const url = new URL(c.req.url);
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" ? url.origin : c.env.APP_URL || url.origin;
}

export default auth;
