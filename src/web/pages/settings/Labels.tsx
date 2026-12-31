import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Empty, Input, LayerDialog } from "@cloudflare/kumo";
import { api, keys, useMe } from "../../api";
import type { Label } from "@shared/types";
import { toast } from "../../lib/toast";
import { Confirm } from "../../components/Confirm";
import { Section } from "./Section";

export default function LabelsTab() {
  const me = useMe();
  const qc = useQueryClient();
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
    } catch (e) { toast.error(e); }
  };
  const saveEdit = async () => {
    if (!editing) return;
    try {
      await api.patch(`/api/labels/${editing.id}`, { name: editing.name.trim(), description: editing.description.trim() });
      setEditing(null);
      refresh();
    } catch (e) { toast.error(e); }
  };

  return (
    <>
      <Section title="Labels" hint="Labels sort incoming mail. The description tells the filter when to use each label.">
        <div className="mb-4 flex flex-wrap gap-2">
          <Input aria-label="Label name" placeholder="Label name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} className="w-40" />
          <Input aria-label="Label description" placeholder="When to use this label" value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={300} className="min-w-56 flex-1" />
          <Button variant="primary" disabled={!name.trim()} onClick={() => void add()}>Add</Button>
        </div>
        {labels.length === 0 ? (
          <Empty size="sm" title="No labels yet" />
        ) : (
          <div className="space-y-1">
            {labels.map((l) => (
              <div key={l.id} className="flex items-center gap-2 py-1.5">
                <button className="w-32 truncate text-left text-sm hover:underline underline-offset-2" onClick={() => nav(`/?label=${l.id}`)}>{l.name}</button>
                <span className="flex-1 truncate text-xs text-kumo-subtle">{l.description}</span>
                <Button variant="ghost" size="xs" onClick={() => setEditing({ ...l })}>Edit</Button>
                <Button variant="ghost" size="xs" onClick={() => setDelLabel(l)}>Delete</Button>
              </div>
            ))}
          </div>
        )}
      </Section>
      <Confirm open={!!delLabel} onClose={() => setDelLabel(null)} onConfirm={() => void api.del(`/api/labels/${delLabel!.id}`).then(refresh, toast.error)} title={`Delete ${delLabel?.name}?`} action="Delete">
        It comes off every conversation. No mail is deleted.
      </Confirm>
      <LayerDialog.Root open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        <LayerDialog.Content size="sm">
          <LayerDialog.Title>Edit label</LayerDialog.Title>
          <LayerDialog.Body>
            {editing && (
              <div className="space-y-3">
                <Input label="Name" value={editing.name} maxLength={40} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
                <Input label="Description" value={editing.description} maxLength={300} onChange={(e) => setEditing({ ...editing, description: e.target.value })} description="Tells the filter when to use this label." />
              </div>
            )}
          </LayerDialog.Body>
          <LayerDialog.Actions dismissLabel="Cancel">
            <LayerDialog.Action onClick={() => void saveEdit()}>Save</LayerDialog.Action>
          </LayerDialog.Actions>
        </LayerDialog.Content>
      </LayerDialog.Root>
    </>
  );
}
