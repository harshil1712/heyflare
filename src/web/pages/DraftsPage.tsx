import { useDrafts, useMe } from "../api";
import { useGroups, useFilters } from "../components/Shell";
import { useCompose } from "../App";
import { useToast } from "../components/Toast";
import { api, keys } from "../api";
import { useQueryClient } from "@tanstack/react-query";
import { ListSkeleton } from "../components/ThreadList";
import { DomainTile } from "../components/DomainTile";
import { mailboxDomain } from "../lib/domains";
import { fmtTime } from "../lib/format";
import { Trash2 } from "lucide-react";

export default function DraftsPage() {
  const q = useDrafts();
  const groups = useGroups();
  const filters = useFilters();
  const inScope = (mailboxId: string) =>
    (!filters.mailbox || filters.mailbox === mailboxId) &&
    (!filters.domain || mailboxDomain(groups, mailboxId)?.id === filters.domain);
  const compose = useCompose();
  const qc = useQueryClient();
  const { toast } = useToast();

  const del = (id: string) =>
    api.del(`/api/drafts/${id}`).then(
      () => qc.invalidateQueries({ queryKey: keys.drafts }),
      (e) => toast((e as Error).message, { kind: "error" })
    );

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="hidden lg:flex items-center h-11 px-4 border-b border-border text-[13px] font-medium">Drafts</div>
      <div className="flex-1 overflow-y-auto">
        {q.isLoading ? (
          <ListSkeleton />
        ) : (q.data ?? []).filter((d) => (d.status === "draft" || d.status === "failed") && inScope(d.mailbox_id)).length === 0 ? (
          <div className="flex-1 flex items-center justify-center p-8 text-sm text-muted-foreground">No drafts.</div>
        ) : (
          q.data!
            .filter((d) => (d.status === "draft" || d.status === "failed") && inScope(d.mailbox_id))
            .map((d) => {
              const g = mailboxDomain(groups, d.mailbox_id);
              return (
                <div key={d.id} className="group flex items-start gap-3 px-4 py-2.5 border-b border-border cursor-pointer hover:bg-secondary/60" onClick={() => compose.open({ draft: d })}>
                  <DomainTile name={g?.name ?? ""} index={groups.indexOf(g!)} size={18} className="mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] truncate">
                      {d.to.map((a) => a.name || a.email).join(", ") || <span className="text-muted-foreground">No recipients</span>}
                      <span className="text-muted-foreground"> · {fmtTime(d.updated_at)}</span>
                    </div>
                    <div className="text-[13px] truncate">{d.subject || <span className="text-muted-foreground">(no subject)</span>}</div>
                    {d.status === "failed" && <div className="text-xs text-destructive truncate">Couldn't send — {d.error ?? "unknown error"}</div>}
                  </div>
                  <button
                    className="p-1.5 rounded hover:bg-accent text-muted-foreground opacity-0 group-hover:opacity-100"
                    aria-label="Delete draft"
                    onClick={(e) => { e.stopPropagation(); void del(d.id); }}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              );
            })
        )}
      </div>
    </div>
  );
}
