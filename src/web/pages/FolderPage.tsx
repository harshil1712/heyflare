import { useMemo } from "react";
import { X, Tag } from "lucide-react";
import { useThreads, useMe } from "../api";
import { useFilters, useGroups } from "../components/Shell";
import { ListSkeleton, ThreadListBody } from "../components/ThreadList";
import { Popover, Menu, MenuItem, MenuLabel } from "../components/Menu";
import { mailboxDomain, mailboxById, domainName } from "../lib/domains";
import { DomainTile } from "../components/DomainTile";
import { cn } from "@/lib/utils";

const TITLES: Record<string, string> = { inbox: "Inbox", sent: "Sent", archive: "Archive", spam: "Spam", trash: "Trash" };

export default function FolderPage({ folder, activeId, keysDisabled }: { folder: string; activeId?: string; keysDisabled?: boolean }) {
  const filters = useFilters();
  const groups = useGroups();
  const me = useMe();
  const q = useThreads({ folder, mailbox: filters.mailbox, domain: filters.domain, label: filters.label, unread: filters.unread });
  const labels = me.data?.labels ?? [];

  const pages = q.data?.pages ?? [];
  const important = useMemo(() => pages.flatMap((p) => p.important), [pages]);
  const threads = useMemo(() => pages.flatMap((p) => p.threads), [pages]);

  const scopeName = filters.mailbox ? mailboxById(groups, filters.mailbox)?.email : filters.domain ? domainName(groups, filters.domain) : undefined;
  const labelName = labels.find((l) => l.id === filters.label)?.name;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* List header: title, filter chip, label menu, unread toggle — on every viewport */}
      <div className="flex items-center gap-1 h-11 px-3 border-b border-border shrink-0">
        <span className="text-[13px] font-medium px-1">{TITLES[folder]}</span>
        {filters.hasScope ? (
          <button
            className="flex items-center gap-1.5 h-6 rounded-md bg-secondary px-1.5 text-xs hover:bg-accent"
            onClick={() => filters.patch({ domain: undefined, mailbox: undefined })}
            aria-label="Clear domain filter"
          >
            {filters.domain && <DomainTile name={domainName(groups, filters.domain)} index={groups.findIndex((g) => g.id === filters.domain)} size={12} />}
            <span className="font-mono">{scopeName}</span>
            <X className="size-3" />
          </button>
        ) : null}
        <div className="ml-auto flex items-center gap-0.5">
          <Popover
            trigger={({ open }) => (
              <button className={cn("flex items-center gap-1 h-7 px-2 rounded-md text-xs hover:bg-accent", (open || filters.label) && "bg-accent")} aria-label="Filter by label">
                <Tag className="size-3.5" />
                {labelName ?? "Label"}
              </button>
            )}
          >
            {(close) => (
              <Menu>
                <MenuLabel>Filter by label</MenuLabel>
                <MenuItem checked={!filters.label} onClick={() => { filters.patch({ label: undefined }); close(); }}>All</MenuItem>
                {labels.map((l) => (
                  <MenuItem key={l.id} checked={filters.label === l.id} onClick={() => { filters.patch({ label: l.id }); close(); }}>{l.name}</MenuItem>
                ))}
              </Menu>
            )}
          </Popover>
          <button
            className={cn("h-7 px-2 rounded-md text-xs hover:bg-accent", filters.unread && "bg-accent font-medium")}
            aria-pressed={!!filters.unread}
            onClick={() => filters.patch({ unread: filters.unread ? undefined : "1" })}
          >
            Unread
          </button>
        </div>
      </div>

      {q.isLoading ? (
        <ListSkeleton />
      ) : q.isError ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 p-8">
          <p className="text-sm text-muted-foreground">Couldn't load this list.</p>
          <button className="text-sm underline underline-offset-2" onClick={() => q.refetch()}>Try again</button>
        </div>
      ) : (
        <ThreadListBody
          important={important}
          threads={threads}
          groups={groups}
          labels={labels}
          folder={folder}
          activeId={activeId}
          keysEnabled={!keysDisabled}
          infinite={{ hasMore: !!q.hasNextPage, fetchMore: () => q.fetchNextPage(), fetching: q.isFetchingNextPage }}
          empty={
            folder === "inbox"
              ? filters.hasScope
                ? "No mail here for this filter."
                : "Nothing in your inbox."
              : `Nothing in ${TITLES[folder].toLowerCase()}.`
          }
        />
      )}
    </div>
  );
}
