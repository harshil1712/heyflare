import { Hono, type Context } from "hono";
import type { AppEnv, Env } from "../env";
import type { AccountRow, DomainRow } from "../db";
import { uid, now, toMailbox } from "../db";
import type { Domain } from "@shared/types";
import { deleteAccountData } from "../blobs";
import { withKnowledge } from "../ai/assistant";
import { knowledgeFileOk } from "@shared/knowledge";
import {
  cfConfigured,
  findZone,
  getRoutingSettings,
  enableRouting,
  getCatchAll,
  setCatchAllToWorker,
  targetsWorker,
  listRules,
  ruleMatchesAddress,
  createLiteralRule,
  lookupMx,
  isCloudflareMx,
  CfError,
} from "../cloudflare";

const domains = new Hono<AppEnv>();

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LOCAL_RE = /^[a-z0-9._+-]{1,64}$/;

const workerName = (env: Env) => env.WORKER_NAME || "heyflare";

const NO_TOKEN = "No Cloudflare API token is configured (CF_API_TOKEN). Add one with Zone:Read, Email Routing Settings:Edit and Email Routing Rules:Edit, then press Verify.";

async function mailboxesFor(db: D1Database, domainId: string): Promise<AccountRow[]> {
  const rows = await db.prepare(`SELECT * FROM accounts WHERE domain_id = ? ORDER BY created_at ASC`).bind(domainId).all<AccountRow>();
  return rows.results;
}

async function toDomain(env: Env, d: DomainRow): Promise<Domain> {
  const mailboxes = await mailboxesFor(env.DB, d.id);
  return {
    id: d.id,
    name: d.name,
    status: d.status,
    catch_all_account_id: d.catch_all_account_id,
    error: d.error,
    assistant_instructions: d.assistant_instructions ?? "",
    mailboxes: mailboxes.map(toMailbox),
  };
}

async function ownDomain(c: Context<AppEnv>, id: string): Promise<DomainRow | null> {
  return (await c.env.DB.prepare(`SELECT * FROM domains WHERE id = ? AND user_id = ?`).bind(id, c.get("user").id).first<DomainRow>()) ?? null;
}

/** Where an enabled non-worker catch-all sends its mail, for the takeover warning. */
function catchAllTargetLabel(rule: { actions: { type: string; value?: string[] }[] } | null): string {
  const a = rule?.actions?.[0];
  if (!a) return "somewhere else";
  if (a.type === "forward") return `forwarding to ${(a.value ?? []).join(", ") || "another address"}`;
  if (a.type === "worker") return `the ${(a.value ?? [])[0] ?? "another"} Worker`;
  return `the "${a.type}" action`;
}

/**
 * Find the zone, enable Email Routing, point the catch-all at this Worker. One UPDATE at the end.
 * An *enabled* catch-all that already routes somewhere else is left alone unless the caller
 * explicitly asked to take it over (`take_over_catch_all`). A failed read aborts with a status
 * error and changes nothing — it must never look like "no catch-all".
 * Returns a `notice` worth showing when the catch-all points elsewhere but mail still reaches us
 * through per-address rules.
 */
async function configureWithCloudflare(env: Env, d: DomainRow, opts: { takeOverCatchAll?: boolean } = {}): Promise<string | null> {
  const db = env.DB;
  const name = workerName(env);
  let notice: string | null = null;
  try {
    if (!cfConfigured(env)) throw new Error(NO_TOKEN);
    const zone = await findZone(env, d.name);
    if (!zone) throw new Error(`Zone ${d.name} was not found on this Cloudflare account. Add the domain to Cloudflare (full setup) first.`);
    if (zone.status !== "active") throw new Error(`Zone ${d.name} is "${zone.status}" — Email Routing needs an active zone.`);
    if (zone.type && zone.type !== "full") throw new Error(`Zone ${d.name} uses a ${zone.type} setup; Email Routing requires Cloudflare nameservers (full setup).`);
    d.zone_id = zone.id;
    let settings = await getRoutingSettings(env, zone.id);
    if (!settings.enabled) settings = await enableRouting(env, zone.id);
    let rule = await getCatchAll(env, zone.id);
    let noted = false;
    if (!targetsWorker(rule, name)) {
      // A disabled catch-all, or one set to "drop", is fine to replace. An enabled rule pointing
      // at another destination is not — unless the requester explicitly confirmed the takeover.
      const foreign = rule?.enabled && !rule.actions.every((a) => a.type === "drop");
      if (foreign && !opts.takeOverCatchAll) {
        // Mail can still reach us: an enabled address-specific rule for this Worker is a
        // working setup, so the domain is active and the note is only a notice. A failed read
        // here must be the error — it must never look like "no catch-all".
        const rules = await listRules(env, zone.id);
        const delivers = rules.some((r) => r.enabled && r.matchers.some((m) => m.type === "literal") && targetsWorker(r, name));
        const note = `The catch-all for ${d.name} goes to ${catchAllTargetLabel(rule)} — confirm takeover to point it at ${name}, or add addresses with their own rules.`;
        d.status = delivers ? "active" : "pending";
        d.error = delivers ? null : `Email Routing is on, but ${note.charAt(0).toLowerCase()}${note.slice(1)}`;
        notice = note;
        noted = true;
      } else {
        rule = await setCatchAllToWorker(env, zone.id, name);
      }
    }
    if (!noted) {
      const ready = settings.enabled && targetsWorker(rule, name);
      d.status = ready ? "active" : "pending";
      d.error = ready ? null : `Email Routing status: ${settings.status}`;
    }
  } catch (e) {
    d.status = "error";
    d.error = e instanceof CfError ? e.message : ((e as Error).message ?? "setup failed").slice(0, 500);
  }
  d.updated_at = now();
  await db.prepare(`UPDATE domains SET zone_id = ?, status = ?, error = ?, updated_at = ? WHERE id = ?`).bind(d.zone_id, d.status, d.error, d.updated_at, d.id).run();
  return notice;
}

domains.get("/", async (c) => {
  const rows = await c.env.DB.prepare(`SELECT * FROM domains WHERE user_id = ? ORDER BY created_at ASC`).bind(c.get("user").id).all<DomainRow>();
  const out: Domain[] = [];
  for (const d of rows.results) out.push(await toDomain(c.env, d));
  return c.json(out);
});

domains.post("/", async (c) => {
  const db = c.env.DB;
  const b = await c.req.json<{ name?: string; confirm?: boolean; take_over_catch_all?: boolean }>().catch(() => ({}) as any);
  const name = String(b.name ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN_RE.test(name)) return c.json({ error: "invalid_domain" }, 400);
  const existing = await db.prepare(`SELECT id FROM domains WHERE name = ?`).bind(name).first();
  if (existing) return c.json({ error: "domain_exists" }, 409);

  // Guard: taking over a domain whose mail currently goes elsewhere.
  const mx = await lookupMx(name);
  if (mx.length && !isCloudflareMx(mx) && !b.confirm) return c.json({ error: "mx_in_use", mx }, 409);

  const t = now();
  const d: DomainRow = {
    id: uid(),
    user_id: c.get("user").id,
    name,
    zone_id: null,
    status: "pending",
    catch_all_account_id: null,
    error: null,
    assistant_instructions: "",
    created_at: t,
    updated_at: t,
  };
  await db
    .prepare(`INSERT INTO domains (id, user_id, name, status, catch_all_account_id, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(d.id, d.user_id, d.name, d.status, d.catch_all_account_id, d.error, d.created_at, d.updated_at)
    .run();
  const notice = await configureWithCloudflare(c.env, d, { takeOverCatchAll: b.take_over_catch_all === true });
  return c.json({ ...(await toDomain(c.env, d)), notice });
});

domains.post("/:id/verify", async (c) => {
  const d = await ownDomain(c, c.req.param("id"));
  if (!d) return c.json({ error: "not_found" }, 404);
  const b = await c.req.json<{ take_over_catch_all?: boolean }>().catch(() => ({}) as any);
  const notice = await configureWithCloudflare(c.env, d, { takeOverCatchAll: b.take_over_catch_all === true });
  return c.json({ ...(await toDomain(c.env, d)), notice });
});

domains.patch("/:id", async (c) => {
  const d = await ownDomain(c, c.req.param("id"));
  if (!d) return c.json({ error: "not_found" }, 404);
  const b = await c.req.json<{ catch_all_account_id?: string | null; assistant_instructions?: string }>().catch(() => ({}) as any);
  if (b.assistant_instructions !== undefined) {
    const text = String(b.assistant_instructions ?? "").trim().slice(0, 20_000);
    await c.env.DB.prepare(`UPDATE domains SET assistant_instructions = ?, updated_at = ? WHERE id = ?`).bind(text, now(), d.id).run();
    d.assistant_instructions = text;
  }
  if (b.catch_all_account_id !== undefined) {
    if (b.catch_all_account_id) {
      const mb = await c.env.DB.prepare(`SELECT id FROM accounts WHERE id = ? AND domain_id = ?`).bind(b.catch_all_account_id, d.id).first();
      if (!mb) return c.json({ error: "invalid_mailbox" }, 400);
    }
    d.catch_all_account_id = b.catch_all_account_id || null;
    await c.env.DB.prepare(`UPDATE domains SET catch_all_account_id = ?, updated_at = ? WHERE id = ?`).bind(d.catch_all_account_id, now(), d.id).run();
  }
  return c.json(await toDomain(c.env, d));
});

domains.delete("/:id", async (c) => {
  const d = await ownDomain(c, c.req.param("id"));
  if (!d) return c.json({ error: "not_found" }, 404);
  const db = c.env.DB;
  const boxes = await mailboxesFor(db, d.id);
  for (const acc of boxes) await deleteAccountData(c.env, acc.id);
  await db.prepare(`DELETE FROM domains WHERE id = ?`).bind(d.id).run();
  // Its assistant's files live in an AI Search instance named after the domain; a missing
  // one is fine, a real failure only gets logged — the domain itself is already gone.
  try {
    await c.env.KNOWLEDGE?.delete(d.id);
  } catch (e) {
    const msg = `${(e as Error)?.name} ${(e as Error)?.message}`;
    if (!/not.?found/i.test(msg)) console.warn(JSON.stringify({ src: "domains", level: "warn", message: `Knowledge instance for ${d.id} not deleted: ${msg}` }));
  }
  return c.json({ ok: true });
});

domains.post("/:id/mailboxes", async (c) => {
  const d = await ownDomain(c, c.req.param("id"));
  if (!d) return c.json({ error: "not_found" }, 404);
  const db = c.env.DB;
  const b = await c.req.json<{ local_part?: string; display_name?: string }>().catch(() => ({}) as any);
  const local = String(b.local_part ?? "").trim().toLowerCase();
  if (!LOCAL_RE.test(local) || local.startsWith(".") || local.endsWith(".")) return c.json({ error: "invalid_local_part" }, 400);
  const email = `${local}@${d.name}`;
  const dup = await db.prepare(`SELECT id FROM accounts WHERE user_id = ? AND email = ?`).bind(d.user_id, email).first();
  if (dup) return c.json({ error: "mailbox_exists" }, 409);
  const id = uid();
  const t = now();
  await db
    .prepare(
      `INSERT INTO accounts (id, user_id, email, display_name, signature, created_at, domain_id)
       VALUES (?, ?, ?, ?, '', ?, ?)`
    )
    .bind(id, d.user_id, email, String(b.display_name ?? "").trim().slice(0, 100), t, d.id)
    .run();
  const row = await db.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(id).first<AccountRow>();

  // When the catch-all doesn't reach this Worker, an address needs its own routing rule.
  let warning: string | null = null;
  if (d.zone_id) {
    const name = workerName(c.env);
    try {
      // getCatchAll must throw into this catch: a failed read is NOT "no catch-all", and
      // silently creating a literal rule would shadow the real one.
      const [rules, catchAll] = await Promise.all([listRules(c.env, d.zone_id), getCatchAll(c.env, d.zone_id)]);
      // Cloudflare applies the first matching rule by priority — only that one counts.
      const matching = rules.filter((r) => r.enabled && ruleMatchesAddress(r, email)).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
      if (matching.length) {
        if (!targetsWorker(matching[0], name)) {
          warning = `A routing rule for ${email} already sends its mail to ${catchAllTargetLabel(matching[0])}. Mail for this mailbox will not reach heyflare until that rule is changed.`;
        }
      } else if (!targetsWorker(catchAll, name)) {
        await createLiteralRule(c.env, d.zone_id, email, name);
        // The domain may sit 'pending' only because its catch-all is foreign — with a working
        // per-address rule this domain delivers, so show it as active.
        if (d.status === "pending") {
          await db.prepare(`UPDATE domains SET status = 'active', error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`).bind(now(), d.id).run();
        }
      }
    } catch (e) {
      warning = `Mailbox created, but the routing rule for ${email} could not be checked (${(e as Error).message?.slice(0, 200)}). Verify Email Routing in the Cloudflare dashboard.`;
    }
  }
  return c.json({ mailbox: toMailbox(row!), warning });
});

// ---------- Assistant knowledge (per-domain AI Search instance) ----------
const KNOWLEDGE_FILE_MAX = 4 * 1024 * 1024;
const KNOWLEDGE_NAME_MAX = 128;

interface KnowledgeItemOut {
  id: string;
  name: string;
  size: number;
  status: "indexing" | "ready" | "failed";
}

const toKnowledgeItem = (i: AiSearchItemInfo): KnowledgeItemOut => ({
  id: i.id,
  name: i.key,
  size: i.file_size ?? 0,
  status: i.status === "completed" ? "ready" : i.status === "error" || i.status === "skipped" ? "failed" : "indexing",
});

domains.get("/:id/knowledge", async (c) => {
  const d = await ownDomain(c, c.req.param("id"));
  if (!d) return c.json({ error: "not_found" }, 404);
  const items = await withKnowledge(
    c.env,
    d.id,
    async (kb) => {
      const out: AiSearchItemInfo[] = [];
      for (let page = 1; ; page++) {
        const r = await kb.items.list({ page, per_page: 50 });
        out.push(...r.result);
        if (r.result.length < 50) return out;
      }
    },
    [] as AiSearchItemInfo[]
  );
  return c.json(items.map(toKnowledgeItem));
});

domains.post("/:id/knowledge", async (c) => {
  const d = await ownDomain(c, c.req.param("id"));
  if (!d) return c.json({ error: "not_found" }, 404);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return c.json({ error: "file_required" }, 400);
  if (file.size > KNOWLEDGE_FILE_MAX) return c.json({ error: "file_too_large" }, 413);
  const name = (file.name || "file").slice(0, KNOWLEDGE_NAME_MAX);
  if (!knowledgeFileOk(name)) return c.json({ error: "unsupported_file" }, 400);
  // The instance is created lazily on the first file; `info` is a real lookup, so a missing
  // one falls back to create rather than failing the upload.
  const existing = await withKnowledge(c.env, d.id, async (kb) => ((await kb.info()) ? kb : null), null);
  const kb = existing ?? (await c.env.KNOWLEDGE.create({ id: d.id }));
  // A stream, because a File can't cross the binding.
  const item = await kb.items.upload(name, file.stream());
  return c.json(toKnowledgeItem(item));
});

domains.delete("/:id/knowledge/:itemId", async (c) => {
  const d = await ownDomain(c, c.req.param("id"));
  if (!d) return c.json({ error: "not_found" }, 404);
  const gone = await withKnowledge(
    c.env,
    d.id,
    async (kb) => {
      await kb.items.delete(c.req.param("itemId"));
      return true;
    },
    false
  );
  if (!gone) return c.json({ error: "not_found" }, 404);
  return c.json({ ok: true });
});

export default domains;
