import { Hono } from "hono";
import type { AppEnv } from "../env";
import { deletePushSubscription, upsertPushSubscription } from "../push";

const push = new Hono<AppEnv>();

push.get("/vapid-public-key", (c) => {
  const key = c.env.VAPID_PUBLIC_KEY;
  if (!key) return c.json({ configured: false, publicKey: null });
  return c.json({ configured: true, publicKey: key });
});

push.post("/subscriptions", async (c) => {
  const body = await c.req.json<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>().catch(() => ({}) as any);
  if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) return c.json({ error: "invalid_subscription" }, 400);
  await upsertPushSubscription(c.env, c.get("user").id, { endpoint: body.endpoint, keys: { p256dh: body.keys.p256dh, auth: body.keys.auth } }, c.req.header("user-agent"));
  return c.json({ ok: true });
});

push.delete("/subscriptions", async (c) => {
  const body = await c.req.json<{ endpoint?: string }>().catch(() => ({}) as any);
  if (!body.endpoint) return c.json({ error: "endpoint_required" }, 400);
  const ok = await deletePushSubscription(c.env, c.get("user").id, body.endpoint);
  return c.json({ ok });
});

export default push;
