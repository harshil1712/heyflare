import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { authorizeUrl, consentPayload, getConsent, grantToken, insertSession, mcpCall, pageCookies, pkce, registerClient, seedUser } from "./helpers";

describe("oauth for /mcp", () => {
  it("challenges without a token and publishes both metadata documents", async () => {
    const unauth = await SELF.fetch("http://localhost/mcp", { method: "POST" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("resource_metadata");
    const as = await (await SELF.fetch("http://localhost/.well-known/oauth-authorization-server")).json<any>();
    expect(as.issuer).toBe("http://localhost");
    expect(as.registration_endpoint).toContain("/oauth/register");
    const pr = await (await SELF.fetch("http://localhost/.well-known/oauth-protected-resource/mcp")).json<any>();
    expect(pr.resource).toBe("http://localhost/mcp");
  });

  it("runs the full consent flow and lists tools with the token", async () => {
    const u = await seedUser();
    const s = await insertSession(u.id);
    const clientId = await registerClient();
    const { verifier, challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge);

    // No session: bounced to /login with the authorize URL as next.
    const anon = await getConsent(url);
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toMatch(/^\/login\?next=/);

    // With a session the consent page carries the payload.
    const page = await getConsent(url, s);
    expect(page.status).toBe(200);
    const payload = consentPayload(await page.text());
    expect(payload.client_name).toBe("TestApp");
    expect(payload.scopes).toEqual(["mail:read", "mail:write"]);

    const approve = await SELF.fetch("http://localhost/authorize", {
      method: "POST",
      redirect: "manual",
      headers: { cookie: `hey_session=${s}; ${pageCookies(page)}`, "content-type": "application/x-www-form-urlencoded" },
      body: `handle=${payload.handle}&decision=approve&scope=mail:read&scope=mail:write`,
    });
    expect(approve.status).toBe(302);
    const loc = new URL(approve.headers.get("location")!);
    expect(loc.searchParams.get("code")).toBeTruthy();
    expect(loc.searchParams.get("state")).toBe("s1");

    const token = await SELF.fetch("http://localhost/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, redirect_uri: "http://localhost/cb", client_id: clientId, code_verifier: verifier }),
    });
    expect(token.status).toBe(200);
    const { access_token } = await token.json<any>();

    const init = await mcpCall(access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.status).toBe(200);
    const tools = await mcpCall(access_token, "tools/list", {}, 2);
    const names = (tools.json?.result?.tools ?? []).map((t: any) => t.name);
    expect(names).toContain("list_mailboxes");
    expect(names).toContain("create_draft");
  });

  it("embeds a hostile client name without corrupting the consent page", async () => {
    const u = await seedUser();
    const s = await insertSession(u.id);
    const name = "$'</script><script>x";
    const clientId = await registerClient(name);
    const { challenge } = await pkce();
    const page = await getConsent(authorizeUrl(clientId, challenge), s);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(consentPayload(html).client_name).toBe(name);
    expect(html).not.toContain("</script><script>x");
  });

  it("deny redirects with access_denied; read-only grants hide write tools; revocation and password change cut access", async () => {
    const u = await seedUser({ password: "password123" });
    const s = await insertSession(u.id);

    // Deny.
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await getConsent(authorizeUrl(clientId, challenge), s);
    const payload = consentPayload(await page.text());
    const deny = await SELF.fetch("http://localhost/authorize", {
      method: "POST",
      redirect: "manual",
      headers: { cookie: `hey_session=${s}; ${pageCookies(page)}`, "content-type": "application/x-www-form-urlencoded" },
      body: `handle=${payload.handle}&decision=deny&scope=mail:read`,
    });
    expect(deny.status).toBe(302);
    expect(new URL(deny.headers.get("location")!).searchParams.get("error")).toBe("access_denied");

    // Read-only grant: no write tools.
    const roAccess = await grantToken(["mail:read"], s);
    const roTools = await mcpCall(roAccess, "tools/list", {}, 2);
    const roNames = (roTools.json?.result?.tools ?? []).map((t: any) => t.name);
    expect(roNames).toContain("list_mailboxes");
    expect(roNames).not.toContain("create_draft");
    expect(roNames).not.toContain("update_threads");

    // The grant shows under /api/connections and disconnecting it kills the token.
    const conns = await (await SELF.fetch("http://localhost/api/connections", { headers: { cookie: `hey_session=${s}` } })).json<any[]>();
    expect(conns.length).toBe(1);
    expect(conns[0].name).toBe("TestApp");
    const del = await SELF.fetch(`http://localhost/api/connections/${conns[0].id}`, { method: "DELETE", headers: { cookie: `hey_session=${s}` } });
    expect(del.status).toBe(200);
    expect((await mcpCall(roAccess, "tools/list")).status).toBe(401);

    // Password change revokes what is left too.
    const rwAccess = await grantToken(["mail:read"], s);
    const pw = await SELF.fetch("http://localhost/api/me/password", {
      method: "POST",
      headers: { cookie: `hey_session=${s}`, "content-type": "application/json" },
      body: JSON.stringify({ current: "password123", next: "newpassword9" }),
    });
    expect(pw.status).toBe(200);
    expect((await mcpCall(rwAccess, "tools/list")).status).toBe(401);
  });
});
