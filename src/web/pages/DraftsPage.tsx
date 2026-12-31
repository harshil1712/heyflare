import { TrashIcon } from "@phosphor-icons/react";
import { Button, Empty, Tooltip } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useDrafts, api, keys } from "../api";
import { useGroups, useFilters } from "../components/Shell";
import { useCompose } from "../App";
import { toast } from "../lib/toast";
import { ListSkeleton } from "../components/ThreadList";
import { DomainTile } from "../components/DomainTile";
import { mailboxDomain } from "../lib/domains";
import { fmtTime } from "../lib/format";

export default function DraftsPage() {
  const q = useDrafts();
  const groups = useGroups();
  const filters = useFilters();
  const inScope = (mailboxId: string) =>
    (!filters.mailbox || filters.mailbox === mailboxId) &&
    (!filters.domain || mailboxDomain(groups, mailboxId)?.id === filters.domain);
  const compose = useCompose();
  const qc = useQueryClient();

  const del = (id: string) =>
    api.del(`/api/drafts/${id}`).then(
      () => {
        qc.invalidateQueries({ queryKey: keys.drafts });
        qc.invalidateQueries({ queryKey: keys.counts });
      },
      (e) => toast.error(e),
    );

  const drafts = (q.data ?? []).filter((d) => (d.status === "draft" || d.status === "failed") && inScope(d.mailbox_id));

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="hidden lg:flex items-center h-11 px-4 border-b border-kumo-line text-sm">Drafts</div>
      <div className="flex-1 overflow-y-auto">
        {q.isLoading ? (
          <ListSkeleton />
        ) : drafts.length === 0 ? (
          <div className="flex h-full flex-1 items-center justify-center p-8">
            <Empty size="sm" title="No drafts" />
          </div>
        ) : (
          drafts.map((d) => {
            const g = mailboxDomain(groups, d.mailbox_id);
            return (
              <div key={d.id} className="group flex items-start gap-3 px-4 py-2.5 border-b border-kumo-line cursor-pointer hover:bg-kumo-tint" onClick={() => compose.open({ draft: d })}>
                <DomainTile name={g?.name ?? ""} index={groups.indexOf(g!)} size={18} className="mt-0.5" />
                <div className="flex-1 min-w-0">
                  <div className="text-sm truncate">
                    {d.to.map((a) => a.name || a.email).join(", ") || <span className="text-kumo-subtle">No recipients</span>}
                    <span className="text-kumo-subtle"> · {fmtTime(d.updated_at)}</span>
                  </div>
                  <div className="text-sm truncate">{d.subject || <span className="text-kumo-subtle">(no subject)</span>}</div>
                  {d.status === "failed" && <div className="text-xs text-kumo-danger truncate">Couldn't send — {d.error ?? "unknown error"}</div>}
                </div>
                <Tooltip
                  content="Delete draft"
                  render={
                    <Button
                      variant="ghost"
                      shape="square"
                      size="sm"
                      aria-label="Delete draft"
                      className="text-kumo-subtle lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100"
                      icon={<TrashIcon />}
                      onClick={(e) => { e.stopPropagation(); void del(d.id); }}
                    />
                  }
                />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
