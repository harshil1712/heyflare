import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { DotsThreeIcon } from "@phosphor-icons/react";
import { Badge, Banner, Button, DropdownMenu, Empty, Input, InputArea, InputGroup, LayerCard, LayerDialog, Select, SkeletonLine } from "@cloudflare/kumo";
import { api, ApiError, keys, useDomains } from "../../api";
import type { Domain } from "@shared/types";
import { toast } from "../../lib/toast";
import { Confirm } from "../../components/Confirm";
import { DomainTile } from "../../components/DomainTile";
import { Section } from "./Section";

export default function DomainsTab() {
  const q = useDomains();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const [mxConfirm, setMxConfirm] = useState<{ name: string; mx: string[] } | null>(null);
  const [takeover, setTakeover] = useState<Domain | null>(null);
  const [delDomain, setDelDomain] = useState<Domain | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["domains"] }); qc.invalidateQueries({ queryKey: keys.me }); };

  const add = async (confirm = false) => {
    setAdding(true);
    try {
      const d = await api.post<Domain>("/api/domains", { name: name.trim(), confirm });
      setName("");
      refresh();
      if (d.notice) setTakeover(d);
      else if (d.error) toast.error(d.error);
      else toast.success(`${d.name} added`);
    } catch (e) {
      const err = e as ApiError;
      if (err.code === "mx_in_use") {
        setMxConfirm({ name: name.trim(), mx: err.body?.mx ?? [] });
      } else toast.error(err);
    } finally {
      setAdding(false);
    }
  };

  const verify = async (d: Domain, takeOver = false) => {
    try {
      const r = await api.post<Domain>(`/api/domains/${d.id}/verify`, { take_over_catch_all: takeOver });
      refresh();
      if (r.notice) setTakeover(r);
      else (r.status === "active" ? toast.success : toast.error)(r.status === "active" ? `${d.name} is live` : r.error ?? "Still not verified");
    } catch (e) {
      toast.error(e);
    }
  };

  const addMailbox = async (d: Domain, local: string, displayName: string): Promise<boolean> => {
    try {
      const r = await api.post<{ mailbox: { email: string }; warning: string | null }>(`/api/domains/${d.id}/mailboxes`, { local_part: local, display_name: displayName });
      refresh();
      if (r.warning) toast.error(r.warning, { timeout: 9000 });
      else toast.success(`${r.mailbox.email} added`);
      return true;
    } catch (e) {
      toast.error(e);
      return false;
    }
  };

  const domains = q.data ?? [];
  return (
    <>
      <Section title="Add a domain" hint="The domain must be on Cloudflare (full setup) so Email Routing can deliver to this app.">
        <div className="flex max-w-md gap-2">
          <Input aria-label="Domain name" className="min-w-0" placeholder="example.com" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void add()} />
          <Button variant="primary" loading={adding} disabled={!name.trim()} onClick={() => void add()}>Add domain</Button>
        </div>
      </Section>
      {q.isLoading ? (
        <div className="space-y-3">{[0, 1].map((i) => <SkeletonLine key={i} className="h-24 w-full" />)}</div>
      ) : domains.length === 0 ? (
        <Empty size="sm" title="No domains yet" description="Add your first domain above to start receiving mail." />
      ) : (
        <div className="space-y-6">
          {domains.map((d, i) => (
            <DomainCard key={d.id} d={d} index={i} onVerify={verify} onDelete={() => setDelDomain(d)} onAddMailbox={addMailbox} refresh={refresh} />
          ))}
        </div>
      )}

      <Confirm open={!!mxConfirm} onClose={() => setMxConfirm(null)} onConfirm={() => void add(true)} title={`${mxConfirm?.name} already receives mail`} action="Add anyway" destructive={false}>
        Its mail goes to {mxConfirm?.mx.join(", ")}. Turning on Email Routing moves it to Cloudflare.
      </Confirm>
      <Confirm open={!!takeover} onClose={() => setTakeover(null)} onConfirm={() => void verify(takeover!, true)} title="Take over the catch-all?" action="Take over">
        {takeover?.notice}
      </Confirm>
      <Confirm
        open={!!delDomain}
        onClose={() => setDelDomain(null)}
        onConfirm={() => void api.del(`/api/domains/${delDomain!.id}`).then(refresh, toast.error)}
        title={`Remove ${delDomain?.name}?`}
        action="Remove"
      >
        Its addresses and all their mail are deleted.
      </Confirm>
    </>
  );
}

function DomainCard({ d, index, onVerify, onDelete, onAddMailbox, refresh }: {
  d: Domain; index: number;
  onVerify: (d: Domain, takeOver?: boolean) => void;
  onDelete: () => void;
  onAddMailbox: (d: Domain, local: string, dn: string) => Promise<boolean>;
  refresh: () => void;
}) {
  const nav = useNavigate();
  const [local, setLocal] = useState("");
  const [dn, setDn] = useState("");
  const [delMb, setDelMb] = useState<string | null>(null);
  const [editMb, setEditMb] = useState<{ id: string; email: string; display_name: string; signature: string } | null>(null);

  const setCatchAll = (v: string) => api.patch(`/api/domains/${d.id}`, { catch_all_account_id: v === "reject" ? null : v }).then(refresh, (e) => toast.error(e));
  const patchMailbox = (id: string, body: { display_name?: string; signature?: string }) => api.patch(`/api/mailboxes/${id}`, body).then(refresh, (e) => toast.error(e));
  const catchAllItems = { reject: "Reject it", ...Object.fromEntries(d.mailboxes.map((m) => [m.id, `Deliver to ${m.email}`])) };

  return (
    <LayerCard>
      <LayerCard.Secondary className="flex items-center gap-2.5 px-4 py-3">
        <DomainTile name={d.name} index={index} size={20} className="shrink-0" />
        <button className="min-w-0 flex-1 truncate text-left text-base hover:underline underline-offset-2" onClick={() => nav(`/?domain=${d.id}`)}>{d.name}</button>
        <Badge className="shrink-0" variant={d.status === "active" ? "success" : d.status === "error" ? "error" : "warning"}>{d.status === "active" ? "Active" : d.status === "error" ? "Error" : "Pending"}</Badge>
        <DropdownMenu>
          <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" size="sm" aria-label={`${d.name} actions`} icon={<DotsThreeIcon />} />} />
          <DropdownMenu.Content align="end">
            <DropdownMenu.Item onClick={() => onVerify(d)}>{d.status === "active" ? "Check again" : "Verify"}</DropdownMenu.Item>
            <DropdownMenu.Separator />
            <DropdownMenu.Item variant="danger" onClick={onDelete}>Remove</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu>
      </LayerCard.Secondary>
      <LayerCard.Primary className="space-y-3">
        {d.error && <Banner variant="alert" size="sm" title={d.error} />}
        <div>
          <div className="mb-1.5 text-xs text-kumo-subtle">Addresses</div>
          <div className="space-y-1">
            {d.mailboxes.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center gap-2 py-1">
                <span className="min-w-0 truncate font-mono text-sm">{m.email}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-kumo-subtle">{m.display_name}</span>
                <Button variant="ghost" size="sm" onClick={() => setEditMb({ id: m.id, email: m.email, display_name: m.display_name, signature: m.signature })}>Edit</Button>
                <Button variant="ghost" size="sm" onClick={() => setDelMb(m.id)}>Remove</Button>
              </div>
            ))}
          </div>
          <div className="mt-2 flex max-w-md flex-wrap gap-2">
            <InputGroup className="min-w-0 max-w-56">
              <InputGroup.Input aria-label="Address" placeholder="name" value={local} onChange={(e) => setLocal(e.target.value)} />
              <InputGroup.Addon align="end" className="max-w-2/3 shrink-0"><span className="min-w-0 truncate">@{d.name}</span></InputGroup.Addon>
            </InputGroup>
            <Input aria-label="Display name" className="w-36" placeholder="Display name" value={dn} onChange={(e) => setDn(e.target.value)} />
            <Button variant="outline" disabled={!local.trim()} onClick={async () => { if (await onAddMailbox(d, local.trim(), dn)) { setLocal(""); setDn(""); } }}>Add</Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-kumo-subtle">Mail to any other address:</span>
          <Select className="w-56 max-w-full" value={d.catch_all_account_id ?? "reject"} onValueChange={(v) => setCatchAll(v ?? "reject")} items={catchAllItems} />
        </div>
      </LayerCard.Primary>

      <LayerDialog.Root open={!!editMb} onOpenChange={(o) => !o && setEditMb(null)}>
        <LayerDialog.Content size="sm">
          <LayerDialog.Title>Edit {editMb?.email ?? "address"}</LayerDialog.Title>
          <LayerDialog.Body>
            {editMb && (
              <div className="space-y-3">
                <Input label="Display name" value={editMb.display_name} onChange={(e) => setEditMb({ ...editMb, display_name: e.target.value })} />
                <InputArea label="Signature" minRows={4} value={editMb.signature} onChange={(e) => setEditMb({ ...editMb, signature: e.target.value })} />
              </div>
            )}
          </LayerDialog.Body>
          <LayerDialog.Actions dismissLabel="Cancel">
            <LayerDialog.Action onClick={async () => { await patchMailbox(editMb!.id, { display_name: editMb!.display_name, signature: editMb!.signature }); setEditMb(null); }}>Save</LayerDialog.Action>
          </LayerDialog.Actions>
        </LayerDialog.Content>
      </LayerDialog.Root>
      <Confirm open={!!delMb} onClose={() => setDelMb(null)} onConfirm={() => void api.del(`/api/mailboxes/${delMb}`).then(refresh, toast.error)} title="Remove this address?" action="Remove">
        Its mail is deleted.
      </Confirm>
    </LayerCard>
  );
}
