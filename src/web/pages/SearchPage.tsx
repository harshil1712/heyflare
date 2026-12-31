import { useEffect, useRef, useState } from "react";
import { useSearchParams, useLocation } from "react-router-dom";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useMe, useSearch } from "../api";
import { useGroups, useFilters } from "../components/Shell";
import { ListSkeleton, ThreadListBody } from "../components/ThreadList";

export default function SearchPage() {
  const [sp, setSp] = useSearchParams();
  const loc = useLocation();
  const activeId = loc.pathname.match(/\/t\/([^/]+)/)?.[1];
  const q = sp.get("q") ?? "";
  const [text, setText] = useState(q);
  const input = useRef<HTMLInputElement>(null);
  const filters = useFilters();
  const groups = useGroups();
  const me = useMe();
  const results = useSearch(q, { mailbox: filters.mailbox, domain: filters.domain });

  useEffect(() => setText(q), [q]);
  useEffect(() => {
    const t = setTimeout(() => {
      if (text !== q) setSp((p) => { const n = new URLSearchParams(p); text ? n.set("q", text) : n.delete("q"); return n; }, { replace: true });
    }, 300);
    return () => clearTimeout(t);
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => input.current?.focus(), []);

  const threads = (results.data?.pages ?? []).flatMap((p) => p.threads);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center gap-2 h-12 px-4 border-b border-kumo-line shrink-0">
        <MagnifyingGlassIcon className="size-4 text-kumo-subtle" />
        <input
          ref={input}
          className="flex-1 min-w-0 bg-transparent outline-none text-base placeholder:text-kumo-subtle"
          placeholder="Search mail"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      {!q.trim() ? (
        <div className="flex-1 flex items-center justify-center text-sm text-kumo-subtle p-8">Type to search subjects, senders, and bodies.</div>
      ) : results.isLoading ? (
        <ListSkeleton />
      ) : (
        <ThreadListBody
          important={[]}
          threads={threads}
          groups={groups}
          labels={me.data?.labels ?? []}
          folder="search"
          activeId={activeId}
          infinite={{ hasMore: !!results.hasNextPage, fetchMore: () => results.fetchNextPage(), fetching: results.isFetchingNextPage }}
          empty={`Nothing found for “${q}”.`}
        />
      )}
    </div>
  );
}
