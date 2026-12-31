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
import type { Connection } from "@shared/types";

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

const oauthApi = (c: Context<AppEnv>) => oauthServer(originOf(c.req.raw)).getOAuthApi(c.env);

export const fetchOauth = (c: Context<AppEnv>) => oauthServer(originOf(c.req.raw)).fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext<unknown>);

/** The SPA's index.html with the consent payload embedded for the Consent page to read. */
async function consentPage(c: Context<AppEnv>, payload: Record<string, unknown>): Promise<string> {
  const res = await c.env.ASSETS.fetch(new Request(`${originOf(c.req.raw)}/`, c.req.raw));
  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  // A replacer function keeps `$'`-style sequences in the payload from corrupting the page.
  return (await res.text()).replace("<head>", () => `<head><script type="application/json" id="consent">${json}</script>`);
}

export async function authorize(c: Context<AppEnv>): Promise<Response> {
  const user = await getSessionUser(c);
  const url = new URL(c.req.url);
  if (!user) return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  const oauth = oauthApi(c);
  const consentError = async (message: string) =>
    new Response(await consentPage(c, { error: message }), {
      status: 400,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  try {
    if (c.req.method === "POST") {
      const form = await c.req.raw.formData();
      const handle = String(form.get("handle") ?? "");
      const scopes = form.getAll("scope").map(String);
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
    }
    const request = await oauth.parseAuthRequest(c.req.raw);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    const html = await consentPage(c, {
      handle: consent.handle,
      client_name: details.clientName,
      client_domain: details.clientDomain ?? null,
      redirect_host: details.redirectHost,
      is_local: details.redirectIsLoopback,
      scopes: details.scope.length ? details.scope : Object.keys(OAUTH_SCOPES),
    });
    consent.headers.set("content-type", "text/html; charset=utf-8");
    return new Response(html, { headers: consent.headers });
  } catch (e) {
    // Only a validated client + redirect URI may receive an error redirect; everything
    // else renders here. (consent-page.md's table.)
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError) return consentError(e.description);
    if (e instanceof CimdFetchError) return consentError("This app could not be verified.");
    throw e;
  }
}

/** Revoke every grant a user holds — same blast radius as killing sessions. */
export async function revokeAllGrants(c: Context<AppEnv>): Promise<void> {
  const api = oauthApi(c);
  const userId = c.get("user").id;
  for (const g of (await api.listUserGrants(userId)).items) await api.revokeGrant(g.id, userId);
}

// Settings' "Connected apps" list — mounted at /api/connections behind requireUser.
export const connectionRoutes = new Hono<AppEnv>();
connectionRoutes.get("/", async (c) => {
  const page = await oauthApi(c).listUserGrants(c.get("user").id);
  return c.json(
    page.items.map(
      (g): Connection => ({ id: g.id, name: String((g.metadata as { client_name?: string })?.client_name ?? g.clientId), scopes: g.scope, created_at: g.createdAt * 1000 })
    )
  );
});
connectionRoutes.delete("/:id", async (c) => {
  await oauthApi(c).revokeGrant(c.req.param("id"), c.get("user").id);
  return c.json({ ok: true });
});
