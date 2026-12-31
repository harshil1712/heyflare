// MCP access: this Worker is both the authorization server (/authorize + /oauth/*) and the
// resource server (/mcp). Both are built per request because the app has no fixed hostname —
// the issuer and the resource follow whatever origin the request arrived on.
import { Hono, type Context } from "hono";
import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
} from "@cloudflare/workers-oauth-provider";
import type { AppEnv, Env } from "./env";
import { getSessionUser } from "./auth";
import { OAUTH_SCOPES } from "@shared/oauth";
import type { McpProps } from "./mcp";

const originOf = (req: Request) => new URL(req.url).origin;

export const oauthServer = (origin: string) =>
  new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [`${origin}/mcp`],
    scopesSupported: Object.keys(OAUTH_SCOPES),
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register",
    // Refresh tokens rotate on use; a grant that keeps refreshing stays alive, and one idle
    // for a month signs the client out — connected apps don't fall off after 30 days.
    refreshTokenIdleTTL: 30 * 24 * 60 * 60,
  });

export const fetchOauth = (c: Context<AppEnv>) => oauthServer(originOf(c.req.raw)).fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext<unknown>);

/** The SPA's index.html, from the assets binding. */
async function indexHtml(c: Context<AppEnv>): Promise<string> {
  const res = await c.env.ASSETS.fetch(new Request(`${originOf(c.req.raw)}/`, c.req.raw));
  return res.text();
}

/** index.html with the consent payload (or an error) embedded for the Consent page to read. */
function consentPage(html: string, payload: Record<string, unknown>): string {
  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  // A replacer function keeps `$'`-style sequences in the payload from corrupting the page.
  return html.replace("<head>", () => `<head><script type="application/json" id="consent">${json}</script>`);
}

async function renderConsentError(c: Context<AppEnv>, message: string): Promise<Response> {
  return new Response(consentPage(await indexHtml(c), { error: message }), {
    status: 400,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function authorizeGet(c: Context<AppEnv>): Promise<Response> {
  const user = await getSessionUser(c);
  const url = new URL(c.req.url);
  if (!user) return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  const oauth = oauthServer(url.origin).getOAuthApi(c.env);
  try {
    const request = await oauth.parseAuthRequest(c.req.raw);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    const requested = details.scope.filter((s) => s in OAUTH_SCOPES);
    const html = consentPage(await indexHtml(c), {
      handle: consent.handle,
      client_name: details.clientName,
      client_domain: details.clientDomain ?? null,
      redirect_host: details.redirectHost,
      is_local: details.redirectIsLoopback,
      scopes: requested.length ? requested : Object.keys(OAUTH_SCOPES),
    });
    consent.headers.set("content-type", "text/html; charset=utf-8");
    return new Response(html, { headers: consent.headers });
  } catch (e) {
    // Only a validated client + redirect URI may receive an error redirect; everything
    // else renders here. (consent-page.md's table.)
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError) return renderConsentError(c, e.description);
    if (e instanceof CimdFetchError) return renderConsentError(c, "This app could not be verified.");
    throw e;
  }
}

export async function authorizePost(c: Context<AppEnv>): Promise<Response> {
  const user = await getSessionUser(c);
  if (!user) {
    const url = new URL(c.req.url);
    return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  }
  const oauth = oauthServer(new URL(c.req.url).origin).getOAuthApi(c.env);
  const form = await c.req.raw.formData();
  const handle = String(form.get("handle") ?? "");
  const scopes = form.getAll("scope").map(String).filter((s) => s in OAUTH_SCOPES);
  try {
    if (form.get("decision") !== "approve" || !scopes.length) {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope: scopes });
    const details = await oauth.describeConsent(approved.request);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: user.id,
      metadata: { client_name: details.clientName },
      scope: approved.request.scope,
      props: { userId: user.id } satisfies McpProps,
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    // A used, expired or foreign handle, or scopes we don't support: render, never redirect.
    if (e instanceof AuthorizationError) return renderConsentError(c, e.description);
    if (e instanceof CimdFetchError) return renderConsentError(c, "This app could not be verified.");
    throw e;
  }
}

/** Revoke every grant a user holds — same blast radius as killing sessions. */
export async function revokeAllGrants(env: Env, userId: string): Promise<void> {
  const api = oauthServer("https://heyflare.invalid").getOAuthApi(env);
  let cursor: string | undefined;
  do {
    const page = await api.listUserGrants(userId, { limit: 100, cursor });
    for (const g of page.items) await api.revokeGrant(g.id, userId);
    cursor = page.cursor;
  } while (cursor);
}

// Settings' "Connected apps" list — mounted at /api/connections behind requireUser.
export const connectionRoutes = new Hono<AppEnv>();
connectionRoutes.get("/", async (c) => {
  const api = oauthServer(originOf(c.req.raw)).getOAuthApi(c.env);
  const out: { id: string; name: string; scopes: string[]; created_at: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listUserGrants(c.get("user").id, { limit: 100, cursor });
    for (const g of page.items) {
      out.push({ id: g.id, name: String((g.metadata as { client_name?: string })?.client_name ?? g.clientId), scopes: g.scope, created_at: g.createdAt * 1000 });
    }
    cursor = page.cursor;
  } while (cursor);
  return c.json(out);
});
connectionRoutes.delete("/:id", async (c) => {
  const api = oauthServer(originOf(c.req.raw)).getOAuthApi(c.env);
  await api.revokeGrant(c.req.param("id"), c.get("user").id);
  return c.json({ ok: true });
});

/** Daily KV sweep of expired/orphaned grants and tokens (advanced-configuration.md's pattern). */
export async function purgeOAuth(env: Env): Promise<void> {
  // The server is constructed per request elsewhere; for the sweep only its KV access matters,
  // so a fixed placeholder origin stands in.
  const server = oauthServer("https://heyflare.invalid");
  const cursor = (await env.OAUTH_KV.get("oauth-purge-cursor")) ?? undefined;
  const result = await server.purgeExpiredData(env, { batchSize: 100, cursor });
  if (result.cursor) await env.OAUTH_KV.put("oauth-purge-cursor", result.cursor);
  else await env.OAUTH_KV.delete("oauth-purge-cursor");
}
