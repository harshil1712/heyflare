import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Input } from "@cloudflare/kumo";
import { api, useMe } from "../api";
import { AuthLayout } from "./AuthLayout";

// First-run only: creates the single owner of this heyflare instance.
export default function Setup() {
  const me = useMe();
  const loading = me.isLoading;
  const setupRequired = !!me.data?.setup_required;
  const user = me.data?.user;
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();
  const qc = useQueryClient();

  if (user) return <Navigate to="/" replace />;
  if (!loading && !setupRequired) return <Navigate to="/login" replace />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await api.post("/auth/setup", { email, name, password });
      await qc.invalidateQueries({ queryKey: ["me"] });
      nav("/", { replace: true });
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout title="Set up your login" subtitle="This is a private, single-owner heyflare. You only do this once.">
      <form onSubmit={submit} className="space-y-4">
        <Input label="Your name" placeholder="Farhan" value={name} onChange={(e) => setName(e.target.value)} autoFocus autoComplete="name" />
        <Input label="Email" type="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" description="Used to log in." />
        <Input label="Password" type="password" placeholder="At least 8 characters" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoComplete="new-password" error={err || undefined} />
        <Button type="submit" variant="primary" className="w-full justify-center" loading={busy}>
          Create my login
        </Button>
        <p className="text-xs text-kumo-subtle">Next, add your first domain from Settings.</p>
      </form>
    </AuthLayout>
  );
}
