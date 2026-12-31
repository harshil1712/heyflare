import { useState } from "react";
import { useNavigate, useParams, Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiError, keys, useDomains, useMe } from "../api";
import type { Domain, Label, UserSettings } from "@shared/types";
import type * as T from "@shared/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label as Field } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { Confirm, Modal } from "../components/Modal";
import { Popover, Menu, MenuItem } from "../components/Menu";
import { Ellipsis } from "lucide-react";
import { useToast } from "../components/Toast";
import { DomainTile } from "../components/DomainTile";
import { enableWebPush, disableWebPush, getWebPushState } from "../lib/push";
import { useEffect } from "react";

const TABS = ["domains", "labels", "mail", "account"] as const;

export default function SettingsPage() {
  const { tab } = useParams();
  const nav = useNavigate();
  const t = TABS.includes(tab as any) ? (tab as (typeof TABS)[number]) : "domains";
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="px-6 pt-5 pb-0 border-b border-border">
        <h1 className="text-[20px] font-semibold mb-3">Settings</h1>
        <Tabs value={t} onValueChange={(v) => nav(`/settings/${v}`)}>
          <TabsList variant="line" className="w-full justify-start gap-4 h-9">
            {TABS.map((x) => (
              <TabsTrigger key={x} value={x} className="capitalize px-0">{x}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <div className="flex-1 overflow-y-auto px-6 py-5 max-w-2xl">
        {t === "domains" && <DomainsTab />}
        {t === "labels" && <LabelsTab />}
        {t === "mail" && <MailTab />}
        {t === "account" && <AccountTab />}
      </div>
    </div>
  );
}

function Section({ title, children, hint }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="mb-8">
      <h2 className="text-[15px] font-medium mb-1">{title}</h2>
      {hint && <p className="text-xs text-muted-foreground mb-3">{hint}</p>}
      {children}
    </section>
  );
}

// ---------- Domains ----------
function DomainsTab() {
  const q = useDomains();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const [mxConfirm, setMxConfirm] = useState<{ name: string; mx: string[] } | null>(null);
  const [takeover, setTakeover] = useState<Domain | null>(null);
  const [delDomain, setDelDomain] = useState<Domain | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["domains"] }); qc.invalidateQueries({ queryKey: keys.me }); };

  const add = async (confirm = false, take_over_catch_all = false) => {
    setAdding(true);
    try {
      const d = await api.post<Domain & { notice?: string | null }>("/api/domains", { name: name.trim(), confirm, take_over_catch_all });
      setName("");
      refresh();
      if (d.notice) toast(d.notice);
      else if (d.error) toast(d.error, { kind: "error" });
      else toast(`${d.name} added`);
    } catch (e) {
      const err = e as ApiError;
      if (err.code === "mx_in_use") {
        setMxConfirm({ name: name.trim(), mx: err.body?.mx ?? [] });
      } else toast(err.message, { kind: "error" });
    } finally {
      setAdding(false);
    }
  };

  const verify = async (d: Domain, takeOver = false) => {
    try {
      const r = await api.post<Domain & { notice?: string | null }>(`/api/domains/${d.id}/verify`, { take_over_catch_all: takeOver });
      refresh();
      if (r.notice) setTakeover({ ...r, error: r.notice });
      else toast(r.status === "active" ? `${d.name} is live` : r.error ?? "Still not verified", { kind: r.status === "active" ? "success" : "error" });
    } catch (e) {
      toast((e as Error).message, { kind: "error" });
    }
  };

  const addMailbox = async (d: Domain, local: string, displayName: string): Promise<boolean> => {
    try {
      const r = await api.post<{ mailbox: any; warning: string | null }>(`/api/domains/${d.id}/mailboxes`, { local_part: local, display_name: displayName });
      refresh();
      if (r.warning) toast(r.warning, { kind: "error", duration: 9000 });
      else toast(`${r.mailbox.email} added`, { kind: "success" });
      return true;
    } catch (e) {
      toast((e as Error).message, { kind: "error" });
      return false;
    }
  };

  const domains = q.data ?? [];
  return (
    <>
      <Section title="Add a domain" hint="The domain must be on Cloudflare (full setup) so Email Routing can deliver to this app.">
        <div className="flex gap-2 max-w-md">
          <Input placeholder="example.com" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void add()} />
          <Button disabled={!name.trim() || adding} onClick={() => void add()}>Add domain</Button>
        </div>
      </Section>
      {q.isLoading ? (
        <div className="space-y-3">{[0, 1].map((i) => <Skeleton key={i} className="h-24 w-full" />)}</div>
      ) : domains.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
          No domains yet — add your first domain above to start receiving mail.
        </div>
      ) : (
        <div className="space-y-6">
          {domains.map((d, i) => (
            <DomainCard key={d.id} d={d} index={i} onVerify={verify} onDelete={() => setDelDomain(d)} onAddMailbox={addMailbox} onTakeover={() => setTakeover(d)} toast={toast} refresh={refresh} />
          ))}
        </div>
      )}

      <Confirm
        open={!!mxConfirm}
        onClose={() => setMxConfirm(null)}
        onConfirm={() => { void add(true); }}
        title={`${mxConfirm?.name} already receives mail`}
        body={
          <span>
            Its MX records point somewhere else{mxConfirm?.mx.length ? ":" : "."}
            {mxConfirm?.mx.length ? (
              <span className="mt-2 block font-mono text-xs">{mxConfirm.mx.join(", ")}</span>
            ) : null}
            <span className="mt-2 block">Adding it here won't move anything until you switch to Cloudflare nameservers — continue?</span>
          </span>
        }
        confirmLabel="Add anyway"
      />
      <Confirm
        open={!!takeover}
        onClose={() => setTakeover(null)}
        onConfirm={() => { void verify(takeover!, true); setTakeover(null); }}
        title="Take over the catch-all?"
        body={takeover?.error ?? takeover?.notice ?? `The catch-all for ${takeover?.name} currently goes somewhere else. Taking over will route all unmatched mail to heyflare.`}
        confirmLabel="Take over"
      />
      <Confirm
        open={!!delDomain}
        onClose={() => setDelDomain(null)}
        onConfirm={async () => { await api.del(`/api/domains/${delDomain!.id}`); refresh(); setDelDomain(null); }}
        title={`Remove ${delDomain?.name}?`}
        body="All its mailboxes and their mail will be deleted."
        confirmLabel="Remove"
        danger
      />
    </>
  );
}

function DomainCard({ d, index, onVerify, onDelete, onAddMailbox, onTakeover, toast, refresh }: {
  d: Domain; index: number;
  onVerify: (d: Domain, takeOver?: boolean) => void;
  onDelete: () => void;
  onAddMailbox: (d: Domain, local: string, dn: string) => Promise<boolean>;
  onTakeover: () => void;
  toast: ReturnType<typeof useToast>["toast"];
  refresh: () => void;
}) {
  const nav = useNavigate();
  const [local, setLocal] = useState("");
  const [dn, setDn] = useState("");
  const [delMb, setDelMb] = useState<string | null>(null);
  const [editMb, setEditMb] = useState<{ id: string; email: string; display_name: string; signature: string } | null>(null);

  const setCatchAll = (v: string) => api.patch(`/api/domains/${d.id}`, { catch_all_account_id: v === "reject" ? null : v }).then(refresh, (e) => toast((e as Error).message, { kind: "error" }));
  const patchMailbox = (id: string, body: { display_name?: string; signature?: string }) => api.patch(`/api/mailboxes/${id}`, body).then(refresh, (e) => toast((e as Error).message, { kind: "error" }));

  return (
    <div className="rounded-lg border border-border">
      <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border">
        <DomainTile name={d.name} index={index} size={20} className="shrink-0" />
        <button className="font-medium text-[15px] flex-1 min-w-0 truncate text-left hover:underline underline-offset-2" onClick={() => nav(`/?domain=${d.id}`)}>{d.name}</button>
        <span className="text-xs text-muted-foreground shrink-0">{d.status === "active" ? "Active" : d.status === "error" ? "Error" : "Pending"}</span>
        <Popover
          trigger={({ open }) => (
            <button className={cn("p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent shrink-0", open && "bg-accent text-foreground")} aria-label={`${d.name} actions`}>
              <Ellipsis className="size-4" />
            </button>
          )}
        >
          {(close) => (
            <Menu>
              <MenuItem onClick={() => { onVerify(d); close(); }}>{d.status === "active" ? "Check again" : "Verify"}</MenuItem>
              {d.notice && <MenuItem onClick={() => { onTakeover(); close(); }}>Take over the catch-all</MenuItem>}
              <MenuItem onClick={() => { onDelete(); close(); }}>Remove</MenuItem>
            </Menu>
          )}
        </Popover>
      </div>
      <div className="px-4 py-3 space-y-3">
        {(d.notice ?? d.error) && (
          <div className="text-xs rounded-md bg-secondary px-3 py-2 text-muted-foreground">
            {d.notice ?? d.error}
            {d.notice && (
              <>{" "}<button className="underline underline-offset-2" onClick={onTakeover}>Take over the catch-all</button></>
            )}
          </div>
        )}
        <div>
          <div className="text-xs text-muted-foreground mb-1.5">Addresses</div>
          <div className="space-y-1">
            {d.mailboxes.map((m) => (
              <div key={m.id} className="flex items-center gap-2 py-1 flex-wrap">
                <span className="font-mono text-[13px] min-w-0 truncate">{m.email}</span>
                <span className="text-xs text-muted-foreground flex-1 min-w-0 truncate">{m.display_name}</span>
                <button className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setEditMb({ id: m.id, email: m.email, display_name: m.display_name, signature: m.signature })}>Edit</button>
                <button className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setDelMb(m.id)}>Remove</button>
              </div>
            ))}
          </div>
          <div className="flex gap-2 mt-2 max-w-md">
            <Input className="h-8 text-xs" placeholder={`name@${d.name}`} value={local} onChange={(e) => setLocal(e.target.value)} />
            <Input className="h-8 w-36 text-xs" placeholder="Display name" value={dn} onChange={(e) => setDn(e.target.value)} />
            <Button size="sm" variant="outline" disabled={!local.trim()} onClick={async () => { if (await onAddMailbox(d, local.trim(), dn)) { setLocal(""); setDn(""); } }}>Add</Button>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">Mail to any other address:</span>
          <Select value={d.catch_all_account_id ?? "reject"} onValueChange={setCatchAll}>
            <SelectTrigger size="sm" className="h-7 w-56"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="reject">Reject it</SelectItem>
              {d.mailboxes.map((m) => <SelectItem key={m.id} value={m.id}>Deliver to {m.email}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {d.dns.length > 0 && d.status !== "active" && (
          <div className="text-xs">
            <div className="text-muted-foreground mb-1">DNS records to add:</div>
            <div className="font-mono text-[11px] space-y-0.5 rounded-md bg-secondary p-2 overflow-x-auto">
              {d.dns.map((r, i) => <div key={i}>{r.type} {r.name} → {r.content}{r.priority != null ? ` (${r.priority})` : ""}</div>)}
            </div>
          </div>
        )}
      </div>
      <Modal open={!!editMb} onClose={() => setEditMb(null)} title={`Edit ${editMb?.email ?? "address"}`}>
        {editMb && (
          <div className="space-y-3">
            <div className="grid gap-1.5">
              <Field>Display name</Field>
              <Input value={editMb.display_name} onChange={(e) => setEditMb({ ...editMb, display_name: e.target.value })} />
            </div>
            <div className="grid gap-1.5">
              <Field>Signature</Field>
              <textarea
                className="w-full min-h-24 rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus-visible:border-ring"
                value={editMb.signature}
                onChange={(e) => setEditMb({ ...editMb, signature: e.target.value })}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditMb(null)}>Cancel</Button>
              <Button onClick={async () => { await patchMailbox(editMb.id, { display_name: editMb.display_name, signature: editMb.signature }); setEditMb(null); }}>Save</Button>
            </div>
          </div>
        )}
      </Modal>
      <Confirm
        open={!!delMb}
        onClose={() => setDelMb(null)}
        onConfirm={async () => { await api.del(`/api/mailboxes/${delMb}`); refresh(); setDelMb(null); }}
        title="Remove this address?"
        body="Its mail will be deleted."
        confirmLabel="Remove"
        danger
      />
    </div>
  );
}

// ---------- Labels ----------
function LabelsTab() {
  const me = useMe();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [editing, setEditing] = useState<Label | null>(null);
  const [delLabel, setDelLabel] = useState<Label | null>(null);
  const nav = useNavigate();
  const labels = me.data?.labels ?? [];
  const refresh = () => { qc.invalidateQueries({ queryKey: keys.me }); };

  const add = async () => {
    try {
      await api.post("/api/labels", { name: name.trim(), description: desc.trim() });
      setName(""); setDesc("");
      refresh();
    } catch (e) { toast((e as Error).message, { kind: "error" }); }
  };
  const move = async (l: Label, dir: -1 | 1) => {
    await api.patch(`/api/labels/${l.id}`, { position: l.position + dir }).catch((e) => toast((e as Error).message, { kind: "error" }));
    refresh();
  };
  const saveEdit = async () => {
    if (!editing) return;
    try {
      await api.patch(`/api/labels/${editing.id}`, { name: editing.name.trim(), description: editing.description.trim(), position: editing.position });
      setEditing(null);
      refresh();
    } catch (e) { toast((e as Error).message, { kind: "error" }); }
  };

  return (
    <>
      <Section title="Labels" hint="Labels sort incoming mail. The description tells the filter when to use each label.">
        <div className="flex gap-2 mb-4 max-w-lg">
          <Input placeholder="Label name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} className="w-40" />
          <Input placeholder="Description — tells the filter when to use this label" value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={300} />
          <Button disabled={!name.trim()} onClick={() => void add()}>Add</Button>
        </div>
        {labels.length === 0 ? (
          <p className="text-sm text-muted-foreground">No labels yet.</p>
        ) : (
          <div className="space-y-1">
            {labels.map((l, i) => (
              <div key={l.id} className="flex items-center gap-2 py-1.5">
                <button className="text-[13px] font-medium w-32 truncate text-left hover:underline underline-offset-2" onClick={() => nav(`/?label=${l.id}`)}>{l.name}</button>
                <span className="text-xs text-muted-foreground flex-1 truncate">{l.description}</span>
                <Button variant="ghost" size="xs" disabled={i === 0} onClick={() => void move(l, -1)}>↑</Button>
                <Button variant="ghost" size="xs" disabled={i === labels.length - 1} onClick={() => void move(l, 1)}>↓</Button>
                <Button variant="ghost" size="xs" onClick={() => setEditing({ ...l })}>Edit</Button>
                <Button variant="ghost" size="xs" onClick={() => setDelLabel(l)}>Delete</Button>
              </div>
            ))}
          </div>
        )}
      </Section>
      <Confirm
        open={!!delLabel}
        onClose={() => setDelLabel(null)}
        onConfirm={async () => { await api.del(`/api/labels/${delLabel!.id}`); refresh(); setDelLabel(null); }}
        title={`Delete ${delLabel?.name}?`}
        body="The label comes off every conversation; nothing is deleted."
        confirmLabel="Delete"
      />
      <Modal open={!!editing} onClose={() => setEditing(null)} title="Edit label">
        {editing && (
          <div className="space-y-3">
            <div className="grid gap-1.5">
              <Field>Name</Field>
              <Input value={editing.name} maxLength={40} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            </div>
            <div className="grid gap-1.5">
              <Field>Description</Field>
              <Input value={editing.description} maxLength={300} onChange={(e) => setEditing({ ...editing, description: e.target.value })} />
              <p className="text-xs text-muted-foreground">Tells the filter when to use this label.</p>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
              <Button onClick={() => void saveEdit()}>Save</Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}

// ---------- Mail ----------
function MailTab() {
  const me = useMe();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [push, setPush] = useState<string>("loading");
  useEffect(() => { void getWebPushState().then((s) => setPush(s)); }, []);
  const s = me.data?.user?.settings ?? {};

  const save = async (patch: Partial<UserSettings>) => {
    try {
      await api.patch("/api/me", { settings: patch });
      qc.invalidateQueries({ queryKey: keys.me });
    } catch (e) { toast((e as Error).message, { kind: "error" }); }
  };

  return (
    <>
      <Section title="Sort incoming mail automatically" hint="Spam, labels, and “needs attention” are decided by the mail filter for new mail.">
        <div className="flex items-center gap-3">
          <Switch checked={s.triage !== false} onCheckedChange={(v) => void save({ triage: v })} id="triage" />
          <Field htmlFor="triage" className="text-[13px] font-normal">Sort new mail automatically</Field>
        </div>
      </Section>
      <Section title="Undo send" hint="After you hit send, you have a few seconds to take it back.">
        <Select value={String(s.undoSendSeconds ?? 10)} onValueChange={(v) => void save({ undoSendSeconds: Number(v) })}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            {[0, 5, 10, 20, 30].map((n) => <SelectItem key={n} value={String(n)}>{n === 0 ? "Off" : `${n} seconds`}</SelectItem>)}
          </SelectContent>
        </Select>
      </Section>
      <Section title="Delete trash and spam" hint="Conversations in trash and spam are permanently removed after this long.">
        <Select value={String(s.deleteAfterDays ?? 0)} onValueChange={(v) => void save({ deleteAfterDays: Number(v) })}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="0">Never</SelectItem>
            <SelectItem value="30">After 30 days</SelectItem>
            <SelectItem value="90">After 90 days</SelectItem>
          </SelectContent>
        </Select>
      </Section>
      <Section title="Notifications" hint="Push notifications for new inbox mail on this device.">
        {push === "on" ? (
          <Button variant="outline" onClick={async () => { await disableWebPush(); setPush("off"); }}>Turn off notifications</Button>
        ) : push === "needs_install" ? (
          <p className="text-xs text-muted-foreground">On iPhone, install heyflare to your Home Screen first, then turn notifications on here.</p>
        ) : push === "unsupported" ? (
          <p className="text-xs text-muted-foreground">This browser doesn't support push notifications.</p>
        ) : push === "no_vapid" ? (
          <p className="text-xs text-muted-foreground">Push isn't configured on this instance.</p>
        ) : (
          <Button variant="outline" onClick={async () => { await enableWebPush().catch((e) => toast((e as Error).message, { kind: "error" })); setPush(await getWebPushState()); }}>Turn on notifications</Button>
        )}
      </Section>
    </>
  );
}

// ---------- Account ----------
function AccountTab() {
  const me = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const { toast } = useToast();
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

  const saveName = async () => { await api.patch("/api/me", { name }); qc.invalidateQueries({ queryKey: keys.me }); toast("Saved"); };
  const savePw = async () => {
    try {
      await api.post<T.ApiErrorBody>("/api/me/password", { current: pw.current, next: pw.next } satisfies T.PasswordChangeBody);
      setPw({ current: "", next: "" });
      toast("Password changed");
    } catch (e) { toast((e as Error).message, { kind: "error" }); }
  };
  const signOut = async () => { await api.post("/auth/logout"); qc.clear(); nav("/login"); };

  return (
    <>
      <Section title="Name">
        <div className="flex gap-2 max-w-sm">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
          <Button variant="outline" onClick={() => void saveName()}>Save</Button>
        </div>
      </Section>
      <Section title="Password">
        <div className="grid gap-2 max-w-sm">
          <Input type="password" placeholder="Current password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} autoComplete="current-password" />
          <Input type="password" placeholder="New password (8+ characters)" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} autoComplete="new-password" />
          <div><Button variant="outline" disabled={pw.next.length < 8 || !pw.current} onClick={() => void savePw()}>Change password</Button></div>
        </div>
      </Section>
      <Section title="Two-factor authentication">
        {tfa?.enabled ? (
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <span className="text-[13px]">On{tfa.recovery_left ? ` · ${tfa.recovery_left} recovery codes left` : ""}</span>
              <Button variant="outline" size="sm" onClick={() => { setTfaPrompt("disable"); setTfaPw(""); setTfaCode(""); }}>Turn off</Button>
              <Button variant="ghost" size="sm" onClick={() => { setTfaPrompt("regen"); setTfaPw(""); setTfaCode(""); }}>New recovery codes</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 max-w-sm">
            {!setupTfa ? (
              <Button variant="outline" onClick={async () => setSetupTfa(await api.post<T.TwoFactorSetupResponse>("/api/me/2fa/setup"))}>Set up two-factor</Button>
            ) : (
              <>
                <p className="text-xs text-muted-foreground">Scan the code with your authenticator app, or enter the secret, then type the 6-digit code it shows.</p>
                {qr && <img src={qr} alt="Two-factor setup QR code" width={160} height={160} className="rounded-md border border-border" />}
                <code className="block text-xs font-mono bg-secondary rounded-md p-2 break-all select-all">{setupTfa.secret}</code>
                <div className="flex gap-2">
                  <Input inputMode="numeric" placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} className="w-32 font-mono" />
                  <Button
                    disabled={code.trim().length < 6}
                    onClick={async () => {
                      try {
                        const r = await api.post<T.RecoveryCodesResponse>("/api/me/2fa/enable", { code: code.trim() } satisfies T.TwoFactorCodeBody);
                        setTfa({ enabled: true, recovery_left: r.recovery_codes.length });
                        setSetupTfa(null);
                        setCode("");
                        setCodes(r.recovery_codes);
                        toast("Two-factor is on");
                      } catch (e) { toast((e as Error).message, { kind: "error" }); }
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
      <Modal
        open={!!codes}
        onClose={() => {}}
        title="Recovery codes"
        subtitle="Each code works once if you lose your authenticator. They're only shown now — store them somewhere safe."
        footer={
          <>
            <Button variant="outline" onClick={() => { void navigator.clipboard.writeText((codes ?? []).join("\n")); toast("Copied"); }}>Copy</Button>
            <Button onClick={() => setCodes(null)}>I've saved these</Button>
          </>
        }
      >
        <div className="rounded-md bg-secondary p-3 text-xs font-mono grid grid-cols-2 gap-1 select-all">
          {(codes ?? []).map((c) => <span key={c}>{c}</span>)}
        </div>
      </Modal>
      <Modal
        open={!!tfaPrompt}
        onClose={() => setTfaPrompt(null)}
        title={tfaPrompt === "disable" ? "Turn off two-factor" : "New recovery codes"}
        subtitle={tfaPrompt === "disable" ? "Enter your password and a current authenticator (or recovery) code." : "Enter a current authenticator code. This replaces all existing recovery codes."}
        footer={
          <>
            <Button variant="outline" onClick={() => setTfaPrompt(null)}>Cancel</Button>
            <Button
              disabled={(tfaPrompt === "disable" && !tfaPw) || tfaCode.trim().length < 6}
              onClick={async () => {
                try {
                  if (tfaPrompt === "disable") {
                    await api.post("/api/me/2fa/disable", { password: tfaPw, code: tfaCode.trim() } satisfies T.TwoFactorDisableBody);
                    setTfa({ enabled: false, recovery_left: 0 });
                    toast("Two-factor is off");
                  } else {
                    const r = await api.post<T.RecoveryCodesResponse>("/api/me/2fa/recovery-codes", { code: tfaCode.trim() } satisfies T.TwoFactorCodeBody);
                    setCodes(r.recovery_codes);
                  }
                  setTfaPrompt(null);
                } catch (e) { toast((e as Error).message, { kind: "error" }); }
              }}
            >
              {tfaPrompt === "disable" ? "Turn off" : "Generate"}
            </Button>
          </>
        }
      >
        <div className="grid gap-2">
          {tfaPrompt === "disable" && (
            <Input type="password" placeholder="Password" value={tfaPw} onChange={(e) => setTfaPw(e.target.value)} autoComplete="current-password" />
          )}
          <Input inputMode="numeric" placeholder="123456" value={tfaCode} onChange={(e) => setTfaCode(e.target.value)} className="font-mono" />
        </div>
      </Modal>
      <Section title="Theme">
        <Select value={s.theme ?? "system"} onValueChange={(v) => void api.patch("/api/me", { settings: { theme: v as any } }).then(() => qc.invalidateQueries({ queryKey: keys.me }))}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="system">System</SelectItem>
            <SelectItem value="light">Light</SelectItem>
            <SelectItem value="dark">Dark</SelectItem>
          </SelectContent>
        </Select>
      </Section>
      <Section title="Sign out">
        <Button variant="outline" onClick={() => void signOut()}>Sign out</Button>
        <p className="text-xs text-muted-foreground mt-2">Signed in as {me.data?.user?.email}</p>
      </Section>
    </>
  );
}
