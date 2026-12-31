import { useMemo } from "react";
import { XIcon, TagIcon } from "@phosphor-icons/react";
import { Banner, Button, DropdownMenu, cn } from "@cloudflare/kumo";
import { useThreads, useMe } from "../api";
import { useFilters, useGroups } from "../components/Shell";
import { ListSkeleton, ThreadListBody } from "../components/ThreadList";
import { mailboxById, domainName } from "../lib/domains";
import { DomainTile } from "../components/DomainTile";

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
      <div className="flex items-center gap-1 h-11 px-3 border-b border-kumo-line shrink-0">
        <span className="text-sm px-1">{TITLES[folder]}</span>
        {filters.hasScope ? (
          <button
            className="flex items-center gap-1.5 h-6 rounded-md bg-kumo-recessed px-1.5 text-xs hover:bg-kumo-tint"
            onClick={() => filters.patch({ domain: undefined, mailbox: undefined })}
            aria-label="Clear domain filter"
          >
            {filters.domain && <DomainTile name={domainName(groups, filters.domain)} index={groups.findIndex((g) => g.id === filters.domain)} size={12} />}
            <span className="font-mono">{scopeName}</span>
            <XIcon className="size-3" />
          </button>
        ) : null}
        <div className="ml-auto flex items-center gap-0.5">
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={
                <Button variant="ghost" size="sm" className={cn("text-xs", filters.label && "bg-kumo-tint")} icon={<TagIcon />} aria-label="Filter by label">
                  {labelName ?? "Label"}
                </Button>
              }
            />
            <DropdownMenu.Content align="end">
              <DropdownMenu.RadioGroup value={filters.label ?? ""} onValueChange={(v) => filters.patch({ label: v || undefined })}>
                <DropdownMenu.Label>Filter by label</DropdownMenu.Label>
                <DropdownMenu.RadioItem value="">All</DropdownMenu.RadioItem>
                {labels.map((l) => (
                  <DropdownMenu.RadioItem key={l.id} value={l.id}>
                    {l.name}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu>
          <Button variant="ghost" size="sm" className={cn("text-xs", filters.unread && "bg-kumo-tint")} aria-pressed={!!filters.unread} onClick={() => filters.patch({ unread: filters.unread ? undefined : "1" })}>
            Unread
          </Button>
        </div>
      </div>

      {q.isLoading ? (
        <ListSkeleton />
      ) : q.isError ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8">
          <Banner variant="error" size="sm" title="Couldn't load this list" />
          <Button variant="outline" size="sm" onClick={() => q.refetch()}>Try again</Button>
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
