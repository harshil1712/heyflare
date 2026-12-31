import { Button, Checkbox, Banner } from "@cloudflare/kumo";
import { AuthFrame } from "./AuthLayout";
import { OAUTH_SCOPES, type MailScope } from "@shared/oauth";

interface ConsentPayload {
  handle?: string;
  client_name?: string;
  client_domain?: string | null;
  redirect_host?: string;
  is_local?: boolean;
  scopes?: MailScope[];
  error?: string;
}

function readPayload(): ConsentPayload {
  try {
    const el = document.getElementById("consent");
    return el?.textContent ? (JSON.parse(el.textContent) as ConsentPayload) : {};
  } catch {
    return {};
  }
}

/** /authorize — OAuth consent for MCP clients, served by the Worker with a JSON payload embedded. */
export default function Consent() {
  const p = readPayload();
  return (
    <AuthFrame title={p.error ? "Couldn't connect this app" : `Connect ${p.client_name}?`}>
      {p.error ? (
        <Banner variant="error">{p.error}</Banner>
      ) : (
        <form method="post" className="space-y-4">
          <input type="hidden" name="handle" value={p.handle} />
          {p.is_local && <Banner variant="alert">This gives access to an app on your computer. Continue only if you just started connecting it.</Banner>}
          <p className="text-sm text-kumo-subtle">Access goes to {p.redirect_host}.</p>
          {p.client_domain ? (
            <p className="text-sm text-kumo-subtle">Published by {p.client_domain}.</p>
          ) : (
            <p className="text-sm text-kumo-subtle">This app registered itself, so its name isn't verified.</p>
          )}
          <div className="space-y-2.5">
            {(p.scopes ?? []).map((s) => (
              <Checkbox key={s} name="scope" value={s} label={OAUTH_SCOPES[s] ?? s} defaultChecked />
            ))}
          </div>
          <p className="text-xs text-kumo-subtle">It can't send mail or delete it for good.</p>
          <div className="flex gap-2">
            <Button type="submit" name="decision" value="approve" variant="primary" className="flex-1 justify-center">
              Allow
            </Button>
            <Button type="submit" name="decision" value="deny" variant="outline" className="flex-1 justify-center">
              Deny
            </Button>
          </div>
        </form>
      )}
    </AuthFrame>
  );
}
