import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import type { Label, ThreadSummary } from "@shared/types";
import { Archive, Check, CheckCheck, Flag, Inbox as InboxIcon, MailOpen, Paperclip, Tag, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { fmtTime } from "../lib/format";
import { mailboxDomain, type DomainGroup } from "../lib/domains";
import { DomainTile } from "./DomainTile";
import { Skeleton } from "@/components/ui/skeleton";
import { useThreadAction, useMe, snapshotThreads, undoActions, type ThreadAction } from "../api";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "./Toast";
import { Confirm } from "./Modal";
import { useKeys } from "../lib/keys";
import { Popover, Menu, MenuItem, MenuLabel } from "./Menu";

/** "Priya, Ana" — first couple of participants, then a count. Own addresses don't appear. */
function senderLabel(t: ThreadSummary, mine: Set<string>, folder: string, mailboxEmail: string): string {
  const participants = (t.participants.length ? t.participants : [t.last_from]).filter((a) => !mine.has(a.email.toLowerCase()));
  if (folder === "sent") {
    // Recipients — drop only the mailbox the mail was sent from (self-sends keep the target).
    const rcpts = (t.participants.length ? t.participants : []).filter((a) => a.email.toLowerCase() !== mailboxEmail.toLowerCase());
    const shown = (rcpts.length ? rcpts : participants).slice(0, 2).map((a) => a.name || a.email);
    return `To: ${shown.join(", ")}` + (rcpts.length > 2 ? ` +${rcpts.length - 2}` : "");
  }
  if (!participants.length) return mailboxEmail || t.last_from.name || t.last_from.email;
  const shown = participants.slice(0, 2).map((a) => a.name || a.email);
  return shown.join(", ") + (participants.length > 2 ? ` +${participants.length - 2}` : "");
}

/** Fire an action and toast with Undo — via mutateAsync so it survives unmount. */
export function useActionToast() {
  const act = useThreadAction();
  const qc = useQueryClient();
  const { toast } = useToast();
  return (a: ThreadAction, msg: string) => {
    const undos = undoActions(a, snapshotThreads(qc, a.ids));
    void act.mutateAsync(a).then(
      () =>
        toast(
          msg,
          undos.length
            ? { action: { label: "Undo", onClick: () => { for (const u of undos) void act.mutateAsync(u).catch(() => {}); } } }
            : undefined
        ),
      (e) => toast((e as Error).message, { kind: "error" })
    );
  };
}

export function ThreadRow({
  t,
  groups,
  labels,
  selected,
  checked,
  folder,
  onCheck,
  onDelete,
  mine,
}: {
  t: ThreadSummary;
  groups: DomainGroup[];
  labels: Label[];
  selected: boolean;
  checked: boolean;
  folder: string;
  onCheck: (id: string, on: boolean) => void;
  onDelete: (t: ThreadSummary) => void;
  mine: Set<string>;
}) {
  const nav = useNavigate();
  const loc = useLocation();
  const fire = useActionToast();
  const g = mailboxDomain(groups, t.mailbox_id);
  const label = labels.find((l) => l.id === t.label_id);
  const params = loc.search;
  const pressTimer = useRef<number>(0);
  const longPressed = useRef(false);

  // Long-press selects on touch devices.
  const onTouchStart = () => {
    longPressed.current = false;
    pressTimer.current = window.setTimeout(() => {
      longPressed.current = true;
      onCheck(t.id, !checked);
    }, 500);
  };
  const cancelPress = () => window.clearTimeout(pressTimer.current);

  const quick = (a: ThreadAction, msg: string) => fire(a, msg);
  const mailboxEmail = groups.flatMap((x) => x.mailboxes).find((m) => m.id === t.mailbox_id)?.email ?? "";

  return (
    <div
      data-thread-id={t.id}
      className={cn(
        "group relative flex items-start gap-3 px-3 py-2.5 border-b border-border cursor-pointer min-h-11",
        selected ? "bg-selected" : "hover:bg-secondary/60",
        checked && "bg-selected"
      )}
      onClick={() => {
        if (longPressed.current) { longPressed.current = false; return; }
        nav(`/${folder}/t/${t.id}${params}`);
      }}
      role="link"
      tabIndex={0}
      onKeyDown={(e) => e.key === "Enter" && nav(`/${folder}/t/${t.id}${params}`)}
      onTouchStart={onTouchStart}
      onTouchEnd={cancelPress}
      onTouchMove={cancelPress}
      aria-label={t.subject || "(no subject)"}
    >
      {/* Domain tile — on hover-capable devices the checkbox replaces it in the same box */}
      <span className="relative mt-0.5 block size-[18px] shrink-0">
        <DomainTile name={g?.name ?? ""} index={groups.indexOf(g!)} size={18} className={cn("absolute inset-0", checked ? "invisible" : "group-hover:invisible")} />
        <button
          type="button"
          aria-label={`Select ${t.subject || "conversation"}`}
          aria-pressed={checked}
          className={cn(
            "absolute inset-0 z-10 size-[18px] rounded border border-border bg-background items-center justify-center",
            checked ? "flex" : "hidden group-hover:flex"
          )}
          onClick={(e) => {
            e.stopPropagation();
            onCheck(t.id, !checked);
          }}
        >
          {checked && <Check className="size-3" />}
        </button>
      </span>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2">
          {t.unread ? <span className="size-1.5 rounded-full bg-foreground shrink-0 self-center" aria-label="Unread" /> : null}
          <span className={cn("flex-1 min-w-0 truncate text-[13px]", t.unread && "font-semibold")}>
            {senderLabel(t, mine, folder, mailboxEmail)}
            {t.message_count > 1 && <span className="text-muted-foreground font-normal"> {t.message_count}</span>}
          </span>
          {label && <span className="shrink-0 rounded border border-border px-1 text-[11px] text-muted-foreground truncate max-w-20">{label.name}</span>}
          {t.has_attachments && <Paperclip className="size-3 text-muted-foreground shrink-0 self-center" />}
          <span className="shrink-0 text-xs tnum text-muted-foreground">{fmtTime(t.last_message_at)}</span>
        </div>
        <div className="truncate text-[13px] leading-5">{t.subject || <span className="text-muted-foreground">(no subject)</span>}</div>
        <div className="truncate text-xs text-muted-foreground leading-5">{t.snippet}</div>
      </div>
      {/* Hover quick actions — folder-appropriate */}
      <div className="absolute right-2 top-1/2 -translate-y-1/2 hidden group-hover:flex items-center gap-0.5 rounded-md bg-popover ring-1 ring-border p-0.5 shadow-sm" onClick={(e) => e.stopPropagation()}>
        {t.folder === "spam" ? (
          <>
            <button className="p-1.5 rounded hover:bg-accent" aria-label="Not spam" title="Not spam" onClick={() => quick({ ids: [t.id], action: "not_spam" }, "Moved to inbox — sender allowed")}>
              <InboxIcon className="size-3.5" />
            </button>
            <button className="p-1.5 rounded hover:bg-accent" aria-label="Delete permanently" title="Delete permanently" onClick={() => onDelete(t)}>
              <Trash2 className="size-3.5" />
            </button>
          </>
        ) : t.folder === "trash" ? (
          <>
            <button className="p-1.5 rounded hover:bg-accent" aria-label="Move to inbox" title="Move to inbox" onClick={() => quick({ ids: [t.id], action: "move", folder: "inbox" }, "Moved to inbox")}>
              <InboxIcon className="size-3.5" />
            </button>
            <button className="p-1.5 rounded hover:bg-accent" aria-label="Delete permanently" title="Delete permanently" onClick={() => onDelete(t)}>
              <Trash2 className="size-3.5" />
            </button>
          </>
        ) : (
          <>
            <button className="p-1.5 rounded hover:bg-accent" aria-label="Archive" title="Archive" onClick={() => quick({ ids: [t.id], action: "move", folder: "archive" }, "Archived")}>
              <Archive className="size-3.5" />
            </button>
            <button className="p-1.5 rounded hover:bg-accent" aria-label="Move to trash" title="Move to trash" onClick={() => quick({ ids: [t.id], action: "move", folder: "trash" }, "Moved to trash")}>
              <Trash2 className="size-3.5" />
            </button>
            {t.unread ? (
              <button className="p-1.5 rounded hover:bg-accent" aria-label="Mark read" onClick={() => quick({ ids: [t.id], action: "read" }, "Marked read")}>
                <Check className="size-3.5" />
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export function ListSkeleton({ n = 8 }: { n?: number }) {
  return (
    <div className="px-3 py-2 space-y-3">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="flex gap-3 items-start">
          <Skeleton className="size-[18px] rounded-[4px] mt-1" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3 w-2/3" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function EmptyList({ children }: { children: React.ReactNode }) {
  return <div className="flex-1 flex items-center justify-center p-8 text-sm text-muted-foreground text-center">{children}</div>;
}

export function ThreadListBody({
  important,
  threads,
  groups,
  labels,
  folder,
  activeId,
  keysEnabled = true,
  infinite,
  empty,
}: {
  important: ThreadSummary[];
  threads: ThreadSummary[];
  groups: DomainGroup[];
  labels: Label[];
  folder: string;
  activeId?: string;
  /** False while a conversation owns the keyboard (a thread is open). */
  keysEnabled?: boolean;
  infinite?: { hasMore: boolean; fetchMore: () => void; fetching: boolean };
  empty: React.ReactNode;
}) {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState<number | null>(null);
  const [confirmIds, setConfirmIds] = useState<string[] | null>(null);
  const me = useMe();
  const mine = useMemo(() => new Set((me.data?.mailboxes ?? []).map((m) => m.email.toLowerCase())), [me.data]);
  const fire = useActionToast();
  const sentinel = useRef<HTMLDivElement>(null);
  const loc = useLocation();
  const nav = useNavigate();

  useEffect(() => { setChecked(new Set()); setCursor(null); }, [loc.pathname, loc.search]);

  useEffect(() => {
    if (!infinite?.hasMore || !sentinel.current) return;
    const el = sentinel.current;
    const io = new IntersectionObserver((entries) => entries[0]?.isIntersecting && infinite.fetchMore(), { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [infinite]);

  const all = useMemo(() => [...important, ...threads], [important, threads]);
  const byId = useMemo(() => new Map(all.map((t) => [t.id, t])), [all]);
  const ids = all.map((t) => t.id);
  const allChecked = ids.length > 0 && ids.every((id) => checked.has(id));
  const cur = cursor != null ? all[cursor] : undefined;
  // An open conversation owns the keyboard in every list pane.
  const threadOpen = /\/t\//.test(loc.pathname);

  // The keyboard cursor scrolls into view.
  useEffect(() => {
    if (!cur) return;
    document.querySelector(`[data-thread-id="${cur.id}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cur?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const one = (t: ThreadSummary, a: ThreadAction, msg: string) => fire({ ...a, ids: [t.id] }, msg);

  useKeys(
    {
      j: () => setCursor((c) => Math.min((c ?? -1) + 1, all.length - 1)),
      k: () => setCursor((c) => Math.max((c ?? all.length) - 1, 0)),
      Enter: () => cur && nav(`/${folder}/t/${cur.id}${loc.search}`),
      o: () => cur && nav(`/${folder}/t/${cur.id}${loc.search}`),
      x: () => cur && setChecked((s) => { const n = new Set(s); n.has(cur.id) ? n.delete(cur.id) : n.add(cur.id); return n; }),
      e: () => cur && one(cur, { ids: [cur.id], action: "move", folder: "archive" }, "Archived"),
      "#": () => cur && one(cur, { ids: [cur.id], action: "move", folder: "trash" }, "Moved to trash"),
      "!": () => cur && one(cur, { ids: [cur.id], action: "spam" }, "Marked as spam"),
      u: () => cur && one(cur, { ids: [cur.id], action: cur.unread ? "read" : "unread" }, cur.unread ? "Marked read" : "Marked unread"),
      s: () => cur && one(cur, { ids: [cur.id], action: "important", on: !cur.important }, cur.important ? "Removed from Needs attention" : "Marked Needs attention"),
      Escape: () => { setChecked(new Set()); setCursor(null); },
    },
    keysEnabled && !threadOpen
  );

  const bulk = (a: Omit<ThreadAction, "ids">, msg: string) => {
    const list = [...checked];
    setChecked(new Set());
    fire({ ...a, ids: list }, msg);
  };

  const bulkBarBtn = "hit p-1.5 rounded hover:bg-accent";

  const row = (t: ThreadSummary) => (
    <ThreadRow
      key={t.id}
      t={t}
      groups={groups}
      labels={labels}
      folder={folder}
      selected={activeId === t.id || cur?.id === t.id}
      checked={checked.has(t.id)}
      onDelete={(t) => setConfirmIds([t.id])}
      mine={mine}
      onCheck={(id, on) =>
        setChecked((s) => {
          const n = new Set(s);
          on ? n.add(id) : n.delete(id);
          return n;
        })
      }
    />
  );

  const checkedFolders = useMemo(() => new Set([...checked].map((id) => byId.get(id)?.folder ?? folder)), [checked, byId, folder]);
  const onlyTrash = checked.size > 0 && [...checkedFolders].every((f) => f === "trash");
  const onlySpam = checked.size > 0 && [...checkedFolders].every((f) => f === "spam");

  return (
    <div className="flex-1 min-h-0 flex flex-col relative">
      <div className="flex-1 overflow-y-auto">
        {important.length > 0 && (
          <>
            <div className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">Needs attention</div>
            {important.map(row)}
            <div className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">Everything else</div>
          </>
        )}
        {threads.map(row)}
        {!important.length && !threads.length && <EmptyList>{empty}</EmptyList>}
        {infinite?.hasMore && <div ref={sentinel} className="h-8" />}
        {infinite?.fetching && <ListSkeleton n={3} />}
      </div>
      {checked.size > 0 && (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1 rounded-lg bg-popover ring-1 ring-border shadow-md px-2 py-1.5" role="toolbar" aria-label="Selected conversations">
          <span className="text-xs text-muted-foreground px-1 tnum">{checked.size}</span>
          {onlySpam ? (
            <>
              <button className={bulkBarBtn} aria-label="Not spam" title="Not spam" onClick={() => bulk({ action: "not_spam" }, "Moved to inbox — sender allowed")}>
                <InboxIcon className="size-4" />
              </button>
              <button className={bulkBarBtn} aria-label="Delete permanently" title="Delete permanently" onClick={() => setConfirmIds([...checked])}>
                <Trash2 className="size-4" />
              </button>
            </>
          ) : onlyTrash ? (
            <>
              <button className={bulkBarBtn} aria-label="Move to inbox" title="Move to inbox" onClick={() => bulk({ action: "move", folder: "inbox" }, "Moved to inbox")}>
                <InboxIcon className="size-4" />
              </button>
              <button className={bulkBarBtn} aria-label="Delete permanently" title="Delete permanently" onClick={() => setConfirmIds([...checked])}>
                <Trash2 className="size-4" />
              </button>
            </>
          ) : (
            <>
              <button className={bulkBarBtn} aria-label="Archive" title="Archive" onClick={() => bulk({ action: "move", folder: "archive" }, "Archived")}>
                <Archive className="size-4" />
              </button>
              <button className={bulkBarBtn} aria-label="Move to trash" title="Move to trash" onClick={() => bulk({ action: "move", folder: "trash" }, "Moved to trash")}>
                <Trash2 className="size-4" />
              </button>
              <button className={bulkBarBtn} aria-label="Mark as spam" title="Mark as spam" onClick={() => bulk({ action: "spam" }, "Marked as spam")}>
                <Flag className="size-4" />
              </button>
            </>
          )}
          <Popover
            trigger={({ open }) => (
              <button className={cn(bulkBarBtn, open && "bg-accent")} aria-label="Label" title="Label">
                <Tag className="size-4" />
              </button>
            )}
          >
            {(close) => (
              <Menu>
                <MenuLabel>Label</MenuLabel>
                <MenuItem onClick={() => { bulk({ action: "label", label_id: null }, "Label removed"); close(); }}>None</MenuItem>
                {labels.map((l) => (
                  <MenuItem key={l.id} onClick={() => { bulk({ action: "label", label_id: l.id }, `Labelled ${l.name}`); close(); }}>{l.name}</MenuItem>
                ))}
              </Menu>
            )}
          </Popover>
          <button className={bulkBarBtn} aria-label="Mark read" title="Mark read" onClick={() => bulk({ action: "read" }, "Marked read")}>
            <CheckCheck className="size-4" />
          </button>
          <button className={bulkBarBtn} aria-label="Mark unread" title="Mark unread" onClick={() => bulk({ action: "unread" }, "Marked unread")}>
            <MailOpen className="size-4" />
          </button>
          <button
            className={bulkBarBtn}
            aria-label={allChecked ? "Clear selection" : "Select all"}
            title={allChecked ? "Clear selection" : "Select all"}
            onClick={() => setChecked(allChecked ? new Set() : new Set(ids))}
          >
            <Check className="size-4" />
          </button>
          <button className={bulkBarBtn} aria-label="Close selection" onClick={() => setChecked(new Set())}>
            <X className="size-4" />
          </button>
        </div>
      )}
      <Confirm
        open={!!confirmIds}
        onClose={() => setConfirmIds(null)}
        onConfirm={() => { const ids = confirmIds!; setChecked(new Set()); fire({ ids, action: "delete" }, "Deleted"); }}
        title={confirmIds && confirmIds.length > 1 ? `Delete ${confirmIds.length} conversations permanently?` : "Delete permanently?"}
        body="This removes the mail and its attachments for good."
        confirmLabel="Delete"
      />
    </div>
  );
}
