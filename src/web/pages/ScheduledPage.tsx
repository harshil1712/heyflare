import { Button, Empty } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import type { Draft } from "@shared/types";
import { useDrafts, api, invalidateMail, keys } from "../api";
import { useGroups, useFilters } from "../components/Shell";
import { useCompose } from "../App";
import { toast } from "../lib/toast";
import { ListSkeleton } from "../components/ThreadList";
import { DomainTile } from "../components/DomainTile";
import { mailboxDomain } from "../lib/domains";
import { fmtFull } from "../lib/format";

export default function ScheduledPage() {
  const q = useDrafts();
  const groups = useGroups();
  const filters = useFilters();
  const inScope = (mailboxId: string) =>
    (!filters.mailbox || filters.mailbox === mailboxId) &&
    (!filters.domain || mailboxDomain(groups, mailboxId)?.id === filters.domain);
  const compose = useCompose();
  const qc = useQueryClient();

  const scheduled = (q.data ?? []).filter((d) => (d.status === "scheduled" || d.status === "sending") && inScope(d.mailbox_id));
  const refresh = () => { qc.invalidateQueries({ queryKey: keys.drafts }); qc.invalidateQueries({ queryKey: keys.counts }); };

  const cancel = async (id: string) => {
    try {
      await api.post("/api/send/cancel", { draft_id: id });
      refresh();
      toast("Cancelled — back in drafts");
    } catch (e) {
      toast.error(e);
    }
  };
  const sendNow = async (id: string) => {
    try {
      await api.post("/api/send", { draft_id: id });
      invalidateMail(qc);
      toast.success("Sent");
    } catch (e) {
      toast.error(e);
    }
  };
  const edit = async (id: string) => {
    try {
      await api.post("/api/send/cancel", { draft_id: id });
      const d = await api.get<Draft>(`/api/drafts/${id}`);
      refresh();
      compose.open({ draft: d });
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="hidden lg:flex items-center h-11 px-4 border-b border-kumo-line text-sm">Scheduled</div>
      <div className="flex-1 overflow-y-auto">
        {q.isLoading ? (
          <ListSkeleton />
        ) : scheduled.length === 0 ? (
          <div className="flex h-full flex-1 items-center justify-center p-8">
            <Empty size="sm" title="Nothing scheduled" />
          </div>
        ) : (
          scheduled.map((d) => {
            const g = mailboxDomain(groups, d.mailbox_id);
            return (
              <div key={d.id} className="flex items-start gap-3 px-4 py-3 border-b border-kumo-line">
                <DomainTile name={g?.name ?? ""} index={groups.indexOf(g!)} size={18} className="mt-0.5" />
                <div className="flex-1 min-w-0">
                  <div className="text-sm truncate">{d.to.map((a) => a.name || a.email).join(", ") || <span className="text-kumo-subtle">No recipients</span>}</div>
                  <div className="text-sm truncate">{d.subject || <span className="text-kumo-subtle">(no subject)</span>}</div>
                  <div className="text-xs text-kumo-subtle mt-0.5">{d.status === "sending" ? "Sending…" : d.send_at ? fmtFull(d.send_at) : ""}</div>
                </div>
                <div className="flex gap-1 shrink-0">
                  <Button variant="ghost" size="sm" onClick={() => void edit(d.id)}>Edit</Button>
                  <Button variant="ghost" size="sm" onClick={() => void sendNow(d.id)}>Send now</Button>
                  <Button variant="ghost" size="sm" onClick={() => void cancel(d.id)}>Cancel</Button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
