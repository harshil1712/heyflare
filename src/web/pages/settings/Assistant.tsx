import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Badge, Button, Empty, InputArea, LayerCard, SkeletonLine } from "@cloudflare/kumo";
import { api, keys, useDomains, useKnowledge } from "../../api";
import type { Domain, KnowledgeItem } from "@shared/types";
import { toast } from "../../lib/toast";
import { fmtSize } from "../../lib/format";
import { Confirm } from "../../components/Confirm";
import { DomainTile } from "../../components/DomainTile";
import { Section } from "./Section";

// Document types AI Search can index.
const ACCEPT = ".txt,.md,.markdown,.html,.htm,.pdf,.docx,.odt,.csv,.xlsx,.xls,.ods,.json,.yaml,.yml,.xml";

export default function AssistantTab() {
  const q = useDomains();
  const domains = q.data ?? [];
  return (
    <Section title="Assistant" hint="Each domain has its own assistant. It knows only what you write here, the files you add, and the conversation you're answering.">
      {domains.length === 0 ? (
        <Empty size="sm" title="No domains yet" description="Add a domain in the Domains tab first." />
      ) : (
        <div className="space-y-6">
          {domains.map((d, i) => (
            <DomainAssistant key={d.id} d={d} index={i} />
          ))}
        </div>
      )}
    </Section>
  );
}

function DomainAssistant({ d, index }: { d: Domain; index: number }) {
  const qc = useQueryClient();
  const [text, setText] = useState(d.assistant_instructions);
  const [remove, setRemove] = useState<KnowledgeItem | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const files = useKnowledge(d.id);
  const items = files.data ?? [];
  const refresh = () => qc.invalidateQueries({ queryKey: keys.knowledge(d.id) });

  const save = async () => {
    try {
      await api.patch(`/api/domains/${d.id}`, { assistant_instructions: text });
      qc.invalidateQueries({ queryKey: ["domains"] });
      toast.success("Saved");
    } catch (e) {
      toast.error(e);
    }
  };

  const addFiles = async (list: FileList) => {
    for (const file of list) {
      const form = new FormData();
      form.append("file", file);
      try {
        await api.post(`/api/domains/${d.id}/knowledge`, form);
      } catch (e) {
        toast.error(e);
      }
    }
    refresh();
  };

  return (
    <LayerCard>
      <LayerCard.Secondary className="flex items-center gap-2.5 px-4 py-3">
        <DomainTile name={d.name} index={index} size={20} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate text-base">{d.name}</span>
      </LayerCard.Secondary>
      <LayerCard.Primary className="space-y-4">
        <div>
          <InputArea
            label="Instructions"
            minRows={3}
            placeholder="What the product does, prices, refund rules, tone of voice"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="mt-2">
            <Button variant="outline" size="sm" disabled={text === d.assistant_instructions} onClick={() => void save()}>
              Save
            </Button>
          </div>
        </div>
        <div>
          <div className="mb-1.5 text-xs text-kumo-subtle">Files</div>
          {files.isPending ? (
            <SkeletonLine />
          ) : files.isError ? (
            <p className="text-sm text-kumo-subtle">Couldn't load the files.</p>
          ) : items.length === 0 ? (
            <p className="text-sm text-kumo-subtle">No files yet.</p>
          ) : (
            <ul className="space-y-1">
              {items.map((f) => (
                <li key={f.id} className="flex items-center gap-2 py-1">
                  <span className="min-w-0 flex-1 truncate text-sm">{f.name}</span>
                  <span className="shrink-0 text-xs text-kumo-subtle">{fmtSize(f.size)}</span>
                  <Badge
                    className="shrink-0"
                    variant={f.status === "ready" ? "success" : f.status === "failed" ? "error" : "warning"}
                  >
                    {f.status === "ready" ? "Ready" : f.status === "failed" ? "Failed" : "Indexing"}
                  </Badge>
                  <Button variant="ghost" size="xs" onClick={() => setRemove(f)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-2">
            <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
              Add files
            </Button>
            <input
              ref={fileInput}
              type="file"
              multiple
              accept={ACCEPT}
              hidden
              onChange={(e) => {
                if (e.target.files) void addFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </div>
        </div>
      </LayerCard.Primary>
      <Confirm
        open={!!remove}
        onClose={() => setRemove(null)}
        onConfirm={() => void api.del(`/api/domains/${d.id}/knowledge/${remove!.id}`).then(refresh, toast.error)}
        title={`Remove ${remove?.name}?`}
        action="Remove"
      >
        The assistant will no longer know what's in it.
      </Confirm>
    </LayerCard>
  );
}
