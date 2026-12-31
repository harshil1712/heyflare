import { useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Input } from "@cloudflare/kumo";
import { api, ApiError, useMe } from "../api";
import { AuthLayout } from "./AuthLayout";

export default function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  // Second factor step
  const [ticket, setTicket] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [recoveryMode, setRecoveryMode] = useState(false);
  const nav = useNavigate();
  const qc = useQueryClient();
  const [sp] = useSearchParams();
  const me = useMe();
  const loading = me.isLoading;
  const setupRequired = !!me.data?.setup_required;
  if (!loading && setupRequired) return <Navigate to="/setup" replace />;

  const finish = async () => {
    await qc.invalidateQueries({ queryKey: ["me"] });
    const next = sp.get("next") || "/";
    // /authorize is a Worker route — a client-side nav would never reach it.
    if (next.startsWith("/authorize")) return location.assign(next);
    nav(next, { replace: true });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const r = await api.post<{ mfa_required?: boolean; ticket?: string }>("/auth/login", { email, password });
      if (r.mfa_required && r.ticket) {
        setTicket(r.ticket);
        setCode("");
        return;
      }
      await finish();
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await api.post("/auth/login/2fa", { ticket, code });
      await finish();
    } catch (ex) {
      setErr((ex as Error).message);
      if (ex instanceof ApiError && (ex.code === "mfa_ticket_expired" || ex.code === "mfa_too_many_attempts")) {
        setTicket(null);
        setCode("");
      }
    } finally {
      setBusy(false);
    }
  };

  if (ticket) {
    return (
      <AuthLayout title="Two-factor code" subtitle={recoveryMode ? "Enter one of your recovery codes." : "Enter the 6-digit code from your authenticator app."}>
        <form onSubmit={submitCode} className="space-y-4">
          <Input
            label={recoveryMode ? "Recovery code" : "Code"}
            inputMode={recoveryMode ? "text" : "numeric"}
            autoComplete="one-time-code"
            placeholder={recoveryMode ? "xxxx-xxxx" : "123456"}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            autoFocus
            error={err || undefined}
            className={recoveryMode ? "font-mono" : "font-mono text-[18px]"}
          />
          <Button type="submit" variant="primary" className="w-full justify-center" loading={busy} disabled={!code.trim()}>
            Continue
          </Button>
          <div className="flex items-center justify-between text-xs text-kumo-subtle">
            <button type="button" className="hover:text-kumo-default underline underline-offset-2" onClick={() => { setRecoveryMode((v) => !v); setCode(""); setErr(""); }}>
              {recoveryMode ? "Use authenticator code" : "Use a recovery code"}
            </button>
            <button type="button" className="hover:text-kumo-default" onClick={() => { setTicket(null); setCode(""); setErr(""); }}>
              ← Back
            </button>
          </div>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="Log in" subtitle="Welcome back.">
      <form onSubmit={submit} className="space-y-4">
        <Input label="Email" type="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus autoComplete="email" />
        <Input label="Password" type="password" placeholder="••••••••" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" error={err || undefined} />
        <Button type="submit" variant="primary" className="w-full justify-center" loading={busy}>
          Continue
        </Button>
      </form>
    </AuthLayout>
  );
}
