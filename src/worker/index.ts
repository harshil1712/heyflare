import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { requireUser, scopeMailboxes, getSessionUser } from "./auth";
import { processScheduledSends } from "./send";
import authRoutes from "./routes/auth";
import meRoutes from "./routes/me";
import mailboxRoutes from "./routes/mailboxes";
import mailRoutes from "./routes/mail";
import contactRoutes from "./routes/contacts";
import labelRoutes from "./routes/labels";
import composeRoutes from "./routes/compose";
import domainRoutes from "./routes/domains";
import pushRoutes from "./routes/push";
import { handleInboundEmail } from "./inbound";
import { ensureMigrations } from "./migrations";
import { VERSION, COMMIT, BUILT_AT } from "@shared/version";

export { TimerWorkflow } from "./timers";

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  console.error("Unhandled error", err);
  return c.json({ error: "internal_error", message: (err as Error).message?.slice(0, 300) }, 500);
});

app.route("/auth", authRoutes);

const api = new Hono<AppEnv>();
// Anonymous GET /api/me -> { user: null, setup_required } (used by the register page)
api.get("/me", async (c, next) => {
  const user = await getSessionUser(c);
  if (user) return next();
  const n = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>();
  return c.json({ user: null, mailboxes: [], domains: [], labels: [], setup_required: (n?.n ?? 0) === 0 });
});
// What this deployment is running (used by the update check).
api.get("/version", (c) => c.json({ version: VERSION, commit: COMMIT, built_at: BUILT_AT, latest: null }));
api.use("*", requireUser);
api.route("/me", meRoutes);
api.route("/mailboxes", mailboxRoutes);
api.route("/domains", domainRoutes);
api.route("/push", pushRoutes);

const scoped = new Hono<AppEnv>();
scoped.use("*", scopeMailboxes);
scoped.route("/", mailRoutes); // threads, counts, search, attachments
scoped.route("/contacts", contactRoutes);
scoped.route("/labels", labelRoutes);
scoped.route("/", composeRoutes); // drafts, send
api.route("/", scoped);

api.notFound((c) => c.json({ error: "not_found" }, 404));
app.route("/api", api);

app.all("*", async (c) => {
  if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/auth/")) return c.json({ error: "not_found" }, 404);
  return c.env.ASSETS.fetch(c.req.raw);
});

// ── Cron dispatch ─────────────────────────────────────────────────────────────────────────────
// One daily trigger ("0 4 * * *", wrangler.jsonc): the retention sweep plus the scheduled-send
// backstop. Sends themselves fire as one-shot Workflow timers (TIMERS binding).

/** The cron subsystems, injectable so tests can spy on the dispatch. */
export interface CronSubsystems {
  scheduledSends: (env: Env) => Promise<unknown>;
  retention: (env: Env) => Promise<unknown>;
}

export const cronSubsystems: CronSubsystems = {
  scheduledSends: (env) => processScheduledSends(env),
  // Lazy-loaded as before — the retention code only lands in the isolate when a tick needs it.
  retention: (env) => import("./blobs").then((m) => m.sweepRetention(env)),
};

/** Daily run: scheduled-send backstop plus the Trash/Spam retention sweep. */
export async function runCron(env: Env, systems: CronSubsystems = cronSubsystems) {
  try {
    await systems.scheduledSends(env);
  } catch (e) {
    console.error("scheduled sends failed", e);
  }
  try {
    await systems.retention(env);
  } catch (e) {
    console.error("retention sweep failed", e);
  }
}

export default {
  fetch: async (request: Request, env: Env, ctx: ExecutionContext) => {
    const { pathname } = new URL(request.url);
    // Static assets never need the database; everything else gets a migrated schema first (cached after the first call).
    if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
      try {
        await ensureMigrations(env);
      } catch (e) {
        return Response.json({ error: "migration_failed", message: (e as Error).message?.slice(0, 300) }, { status: 500 });
      }
    }
    return app.fetch(request, env, ctx);
  },
  scheduled: (event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(ensureMigrations(env).then(() => runCron(env)));
  },
  // Cloudflare Email Routing → custom-domain mailboxes.
  email: async (message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) => {
    await ensureMigrations(env);
    return handleInboundEmail(message, env);
  },
};
