import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Button, ClipboardText, Input, LayerDialog, Select } from "@cloudflare/kumo";
import { api, keys, useConnections, useMe, type Connection } from "../../api";
import type * as T from "@shared/types";
import { OAUTH_SCOPES, type MailScope } from "@shared/oauth";
import { toast } from "../../lib/toast";
import { Confirm } from "../../components/Confirm";
import { fmtFull } from "../../lib/format";
import { Section } from "./Section";

export default function AccountTab() {
  const me = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [name, setName] = useState(me.data?.user?.name ?? "");
  const [pw, setPw] = useState({ current: "", next: "" });
  const s = me.data?.user?.settings ?? {};
  const [tfa, setTfa] = useState<T.TwoFactorStatus | null>(null);
  const [setupTfa, setSetupTfa] = useState<T.TwoFactorSetupResponse | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [tfaPrompt, setTfaPrompt] = useState<"disable" | "regen" | null>(null);
  const [tfaPw, setTfaPw] = useState("");
  const [tfaCode, setTfaCode] = useState("");

  useEffect(() => { void api.get<T.TwoFactorStatus>("/api/me/2fa").then(setTfa).catch(() => {}); }, []);
  useEffect(() => {
    if (!setupTfa?.otpauth_url) { setQr(null); return; }
    void import("qrcode").then((Q) => Q.toDataURL(setupTfa.otpauth_url, { margin: 1, width: 160 })).then(setQr).catch(() => setQr(null));
  }, [setupTfa]);

  const saveName = async () => { await api.patch("/api/me", { name }); qc.invalidateQueries({ queryKey: keys.me }); toast.success("Saved"); };
  const savePw = async () => {
    try {
      await api.post("/api/me/password", { current: pw.current, next: pw.next } satisfies T.PasswordChangeBody);
      setPw({ current: "", next: "" });
      toast.success("Password changed");
    } catch (e) { toast.error(e); }
  };
  const signOut = async () => { await api.post("/auth/logout"); qc.clear(); nav("/login"); };

  return (
    <>
      <Section title="Name">
        <div className="flex max-w-sm gap-2">
          <Input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <Button variant="outline" onClick={() => void saveName()}>Save</Button>
        </div>
      </Section>
      <Section title="Password">
        <div className="grid max-w-sm gap-2">
          <Input type="password" aria-label="Current password" placeholder="Current password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} autoComplete="current-password" />
          <Input type="password" aria-label="New password" placeholder="New password (8+ characters)" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} autoComplete="new-password" />
          <div><Button variant="outline" disabled={pw.next.length < 8 || !pw.current} onClick={() => void savePw()}>Change password</Button></div>
        </div>
      </Section>
      <Section title="Two-factor authentication">
        {tfa?.enabled ? (
          <div className="flex items-center gap-3">
            <span className="text-sm">On{tfa.recovery_left ? ` · ${tfa.recovery_left} recovery codes left` : ""}</span>
            <Button variant="outline" size="sm" onClick={() => { setTfaPrompt("disable"); setTfaPw(""); setTfaCode(""); }}>Turn off</Button>
            <Button variant="ghost" size="sm" onClick={() => { setTfaPrompt("regen"); setTfaPw(""); setTfaCode(""); }}>New recovery codes</Button>
          </div>
        ) : (
          <div className="max-w-sm space-y-3">
            {!setupTfa ? (
              <Button variant="outline" onClick={async () => setSetupTfa(await api.post<T.TwoFactorSetupResponse>("/api/me/2fa/setup"))}>Set up two-factor</Button>
            ) : (
              <>
                <p className="text-xs text-kumo-subtle">Scan the code with your authenticator app, or enter the secret, then type the 6-digit code it shows.</p>
                {qr && <img src={qr} alt="Two-factor setup QR code" width={160} height={160} className="rounded-md ring-1 ring-kumo-line" />}
                <ClipboardText size="base" text={setupTfa.secret} className="font-mono" />
                <div className="flex gap-2">
                  <Input aria-label="Code" inputMode="numeric" placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} className="w-32 font-mono" />
                  <Button
                    variant="primary"
                    disabled={code.trim().length < 6}
                    onClick={async () => {
                      try {
                        const r = await api.post<T.RecoveryCodesResponse>("/api/me/2fa/enable", { code: code.trim() } satisfies T.TwoFactorCodeBody);
                        setTfa({ enabled: true, recovery_left: r.recovery_codes.length });
                        setSetupTfa(null);
                        setCode("");
                        setCodes(r.recovery_codes);
                        toast.success("Two-factor is on");
                      } catch (e) { toast.error(e); }
                    }}
                  >
                    Enable
                  </Button>
                  <Button variant="ghost" onClick={() => { setSetupTfa(null); setCode(""); }}>Cancel</Button>
                </div>
              </>
            )}
          </div>
        )}
      </Section>
      <LayerDialog.Root open={!!codes} onOpenChange={(o) => !o && setCodes(null)}>
        <LayerDialog.Content size="sm">
          <LayerDialog.Title>Recovery codes</LayerDialog.Title>
          <LayerDialog.Description>Each code works once if you lose your authenticator. They are only shown now, so store them somewhere safe.</LayerDialog.Description>
          <LayerDialog.Body>
            <div className="grid select-all grid-cols-2 gap-1 rounded-md bg-kumo-recessed p-3 font-mono text-sm">
              {codes?.map((c) => <span key={c}>{c}</span>)}
            </div>
          </LayerDialog.Body>
          <LayerDialog.Actions dismissLabel="Done">
            <LayerDialog.Action onClick={() => void navigator.clipboard.writeText(codes!.join("\n")).then(() => toast.success("Copied"), toast.error)}>Copy codes</LayerDialog.Action>
          </LayerDialog.Actions>
        </LayerDialog.Content>
      </LayerDialog.Root>
      <LayerDialog.Root open={!!tfaPrompt} onOpenChange={(o) => !o && setTfaPrompt(null)}>
        <LayerDialog.Content size="sm">
          <LayerDialog.Title>{tfaPrompt === "disable" ? "Turn off two-factor" : "New recovery codes"}</LayerDialog.Title>
          <LayerDialog.Description>
            {tfaPrompt === "disable" ? "Enter your password and a current authenticator (or recovery) code." : "Enter a current authenticator code. This replaces all existing recovery codes."}
          </LayerDialog.Description>
          <LayerDialog.Body>
            <div className="grid gap-2">
              {tfaPrompt === "disable" && (
                <Input type="password" aria-label="Password" placeholder="Password" value={tfaPw} onChange={(e) => setTfaPw(e.target.value)} autoComplete="current-password" />
              )}
              <Input aria-label="Code" inputMode="numeric" placeholder="123456" value={tfaCode} onChange={(e) => setTfaCode(e.target.value)} className="font-mono" />
            </div>
          </LayerDialog.Body>
          <LayerDialog.Actions dismissLabel="Cancel">
            <LayerDialog.Action
              disabled={(tfaPrompt === "disable" && !tfaPw) || tfaCode.trim().length < 6}
              onClick={async () => {
                try {
                  if (tfaPrompt === "disable") {
                    await api.post("/api/me/2fa/disable", { password: tfaPw, code: tfaCode.trim() } satisfies T.TwoFactorDisableBody);
                    setTfa({ enabled: false, recovery_left: 0 });
                    toast.success("Two-factor is off");
                  } else {
                    const r = await api.post<T.RecoveryCodesResponse>("/api/me/2fa/recovery-codes", { code: tfaCode.trim() } satisfies T.TwoFactorCodeBody);
                    setCodes(r.recovery_codes);
                  }
                  setTfaPrompt(null);
                } catch (e) { toast.error(e); }
              }}
            >
              {tfaPrompt === "disable" ? "Turn off" : "Generate"}
            </LayerDialog.Action>
          </LayerDialog.Actions>
        </LayerDialog.Content>
      </LayerDialog.Root>
      <ConnectedApps />
      <Section title="Theme">
        <Select
          className="w-40"
          value={s.theme ?? "system"}
          onValueChange={(v) => void api.patch("/api/me", { settings: { theme: v } }).then(() => qc.invalidateQueries({ queryKey: keys.me }))}
          items={{ system: "System", light: "Light", dark: "Dark" }}
        />
      </Section>
      <Section title="Sign out">
        <Button variant="outline" onClick={() => void signOut()}>Sign out</Button>
        <p className="mt-2 text-xs text-kumo-subtle">Signed in as {me.data?.user?.email}</p>
      </Section>
    </>
  );
}

/** MCP clients that hold a grant (Claude and other AI apps connected to /mcp). */
function ConnectedApps() {
  const qc = useQueryClient();
  const apps = useConnections();
  const [drop, setDrop] = useState<Connection | null>(null);
  const items = apps.data ?? [];
  return (
    <Section title="Connected apps" hint="Let an AI app such as Claude read your mail and write drafts. Add this address as a custom connector (MCP server).">
      <ClipboardText size="base" text={`${location.origin}/mcp`} className="max-w-sm font-mono" />
      {items.length > 0 && (
        <ul className="mt-3 space-y-1">
          {items.map((a) => (
            <li key={a.id} className="flex items-center gap-2 py-1">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{a.name}</div>
                {a.scopes.map((s) => <div key={s} className="text-xs text-kumo-subtle">{OAUTH_SCOPES[s as MailScope] ?? s}</div>)}
                <div className="text-xs text-kumo-subtle">Connected {fmtFull(a.created_at)}</div>
              </div>
              <Button variant="ghost" size="xs" onClick={() => setDrop(a)}>
                Disconnect
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Confirm
        open={!!drop}
        onClose={() => setDrop(null)}
        onConfirm={() =>
          void api.del(`/api/connections/${drop!.id}`).then(
            () => {
              qc.invalidateQueries({ queryKey: keys.connections });
              toast.success("Disconnected");
            },
            toast.error,
          )
        }
        title={`Disconnect ${drop?.name}?`}
        action="Disconnect"
      >
        It loses access to your mail right away.
      </Confirm>
    </Section>
  );
}
