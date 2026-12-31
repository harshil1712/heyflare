import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import type { Label, ThreadSummary } from "@shared/types";
import {
  CheckIcon,
  ChecksIcon,
  EnvelopeOpenIcon,
  PaperclipIcon,
  TagIcon,
  XIcon,
} from "@phosphor-icons/react";
import { Badge, Button, Checkbox, DropdownMenu, Empty, SkeletonLine, Tooltip, cn } from "@cloudflare/kumo";
import { fmtTime } from "../lib/format";
import { mailboxDomain, type DomainGroup } from "../lib/domains";
import { Confirm } from "./Confirm";
import { DomainTile } from "./DomainTile";
import { SwipeRow } from "./SwipeRow";
import { useMe, type ThreadAction } from "../api";
import { useThreadActions } from "../lib/thread-actions";
import { ACTIONS, folderActions, type ActionDef } from "../lib/actions";
import { useKeys } from "../lib/keys";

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

function GhostIcon({ label, onClick, icon }: { label: string; onClick: () => void; icon: React.ReactNode }) {
  return <Tooltip content={label} render={<Button variant="ghost" size="sm" shape="square" aria-label={label} icon={icon} onClick={onClick} />} />;
}

function ThreadRow({
  t,
  groups,
  labels,
  selected,
  checked,
  folder,
  onCheck,
  onAction,
  mine,
}: {
  t: ThreadSummary;
  groups: DomainGroup[];
  labels: Label[];
  selected: boolean;
  checked: boolean;
  folder: string;
  onCheck: (id: string, on: boolean) => void;
  onAction: (a: ActionDef, ids: string[]) => void;
  mine: Set<string>;
}) {
  const nav = useNavigate();
  const loc = useLocation();
  const { run } = useThreadActions();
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
  const mailboxEmail = groups.flatMap((x) => x.mailboxes).find((m) => m.id === t.mailbox_id)?.email ?? "";

  return (
    <div
      data-thread-id={t.id}
      className={cn(
        "group relative flex min-h-11 cursor-pointer items-start gap-3 border-b border-kumo-line px-3 py-2.5",
        selected || checked ? "bg-kumo-tint" : "bg-kumo-base hover:bg-kumo-tint",
      )}
      onClick={() => {
        if (longPressed.current) {
          longPressed.current = false;
          return;
        }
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
        <span className={cn("absolute inset-0 items-center justify-center", checked ? "flex" : "hidden group-hover:flex")} onClick={(e) => e.stopPropagation()}>
          <Checkbox aria-label={`Select ${t.subject || "conversation"}`} checked={checked} onCheckedChange={(on) => onCheck(t.id, on)} />
        </span>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          {t.unread ? <span className="size-1.5 shrink-0 self-center rounded-full bg-kumo-contrast" aria-label="Unread" /> : null}
          <span className={cn("min-w-0 flex-1 truncate text-base", t.unread && "font-semibold")}>
            {senderLabel(t, mine, folder, mailboxEmail)}
            {t.message_count > 1 && <span className="font-normal text-kumo-subtle"> {t.message_count}</span>}
          </span>
          {label && <Badge variant="outline" className="max-w-20 shrink-0 truncate">{label.name}</Badge>}
          {t.has_attachments && <PaperclipIcon className="size-3 shrink-0 self-center text-kumo-subtle" />}
          <span className="shrink-0 text-xs text-kumo-subtle tabular-nums">{fmtTime(t.last_message_at)}</span>
        </div>
        <div className="truncate text-base">{t.subject || <span className="text-kumo-subtle">(no subject)</span>}</div>
        <div className="truncate text-sm text-kumo-subtle">{t.snippet}</div>
      </div>
      {/* Hover quick actions — folder-appropriate */}
      <div
        className="absolute top-1/2 right-2 hidden -translate-y-1/2 items-center gap-0.5 rounded-md bg-kumo-overlay p-0.5 shadow-sm ring-1 ring-kumo-line group-hover:flex"
        onClick={(e) => e.stopPropagation()}
      >
        {folderActions(t.folder).map((a) => (
          <GhostIcon key={a.label} label={a.label} icon={a.icon} onClick={() => onAction(a, [t.id])} />
        ))}
        {t.folder !== "spam" && t.folder !== "trash" && t.unread ? (
          <GhostIcon label="Mark read" icon={<CheckIcon size={14} />} onClick={() => run({ ids: [t.id], action: "read" }, "Marked read")} />
        ) : null}
      </div>
    </div>
  );
}

export function ListSkeleton({ n = 8 }: { n?: number }) {
  return (
    <div className="space-y-3 px-3 py-2">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="flex items-start gap-3">
          <SkeletonLine className="mt-1 size-[18px] rounded-[4px]" />
          <div className="flex-1 space-y-1.5">
            <SkeletonLine className="h-3 w-2/3" />
            <SkeletonLine className="h-3 w-full" />
            <SkeletonLine className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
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
  empty: string;
}) {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState<number | null>(null);
  const [doomed, setDoomed] = useState<string[] | null>(null);
  const me = useMe();
  const mine = useMemo(() => new Set((me.data?.mailboxes ?? []).map((m) => m.email.toLowerCase())), [me.data]);
  const { run } = useThreadActions();
  const sentinel = useRef<HTMLDivElement>(null);
  const loc = useLocation();
  const nav = useNavigate();

  useEffect(() => {
    setChecked(new Set());
    setCursor(null);
  }, [loc.pathname, loc.search]);

  useEffect(() => {
    if (!infinite?.hasMore || !sentinel.current) return;
    const el = sentinel.current;
    const io = new IntersectionObserver((entries) => entries[0]?.isIntersecting && infinite.fetchMore(), { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [infinite]);

  const all = useMemo(() => [...important, ...threads], [important, threads]);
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

  const runAndDeselect = (a: ActionDef, ids: string[]) => {
    setChecked((s) => new Set([...s].filter((id) => !ids.includes(id))));
    run({ ...a.action, ids }, a.toast);
  };
  const perform = (a: ActionDef, ids: string[]) => (a === ACTIONS.delete ? setDoomed(ids) : runAndDeselect(a, ids));

  useKeys(
    {
      j: () => setCursor((c) => Math.min((c ?? -1) + 1, all.length - 1)),
      k: () => setCursor((c) => Math.max((c ?? all.length) - 1, 0)),
      Enter: () => cur && nav(`/${folder}/t/${cur.id}${loc.search}`),
      o: () => cur && nav(`/${folder}/t/${cur.id}${loc.search}`),
      x: () =>
        cur &&
        setChecked((s) => {
          const n = new Set(s);
          n.has(cur.id) ? n.delete(cur.id) : n.add(cur.id);
          return n;
        }),
      e: () => cur && perform(ACTIONS.archive, [cur.id]),
      "#": () => cur && perform(ACTIONS.trash, [cur.id]),
      "!": () => cur && perform(ACTIONS.spam, [cur.id]),
      u: () => cur && run({ ids: [cur.id], action: cur.unread ? "read" : "unread" }, cur.unread ? "Marked read" : "Marked unread"),
      s: () => cur && run({ ids: [cur.id], action: "important", on: !cur.important }, cur.important ? "Removed from Needs attention" : "Marked Needs attention"),
      Escape: () => {
        setChecked(new Set());
        setCursor(null);
      },
    },
    keysEnabled && !threadOpen,
  );

  const checkedIds = [...checked];
  const bulk = (action: Omit<ThreadAction, "ids">, message: string) => {
    setChecked(new Set());
    run({ ...action, ids: checkedIds }, message);
  };

  const row = (t: ThreadSummary) => {
    // Touch swipe: left trashes (or asks to delete in spam/trash), right toggles read.
    const doomedFolder = t.folder === "spam" || t.folder === "trash";
    const left = doomedFolder
      ? { label: "Delete", icon: ACTIONS.delete.icon, tone: "danger" as const, slideOut: false, run: () => perform(ACTIONS.delete, [t.id]) }
      : { label: "Trash", icon: ACTIONS.trash.icon, tone: "danger" as const, slideOut: true, run: () => perform(ACTIONS.trash, [t.id]) };
    const right = {
      label: t.unread ? "Read" : "Unread",
      icon: <EnvelopeOpenIcon />,
      tone: "info" as const,
      slideOut: false,
      run: () => run({ ids: [t.id], action: t.unread ? "read" : "unread" }, t.unread ? "Marked read" : "Marked unread"),
    };
    return (
      <SwipeRow key={t.id} left={left} right={right}>
        <ThreadRow
          t={t}
          groups={groups}
          labels={labels}
          folder={folder}
          selected={activeId === t.id || cur?.id === t.id}
          checked={checked.has(t.id)}
          onAction={perform}
          mine={mine}
          onCheck={(id, on) =>
            setChecked((s) => {
              const n = new Set(s);
              on ? n.add(id) : n.delete(id);
              return n;
            })
          }
        />
      </SwipeRow>
    );
  };

  const checkedFolders = new Set(all.filter((t) => checked.has(t.id)).map((t) => t.folder));
  const bulkActions = folderActions(checkedFolders.size === 1 ? [...checkedFolders][0]! : "inbox");

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto">
        {important.length > 0 && (
          <>
            <div className="px-3 pt-3 pb-1 text-xs font-medium text-kumo-subtle">Needs attention</div>
            {important.map(row)}
            <div className="px-3 pt-3 pb-1 text-xs font-medium text-kumo-subtle">Everything else</div>
          </>
        )}
        {threads.map(row)}
        {!important.length && !threads.length && (
          <div className="flex flex-1 items-center justify-center p-8">
            <Empty size="sm" title={empty} />
          </div>
        )}
        {infinite?.hasMore && <div ref={sentinel} className="h-8" />}
        {infinite?.fetching && <ListSkeleton n={3} />}
      </div>
      {checked.size > 0 && (
        <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-lg bg-kumo-overlay px-2 py-1.5 shadow-md ring-1 ring-kumo-line" role="toolbar" aria-label="Selected conversations">
          <span className="px-1 text-xs text-kumo-subtle tabular-nums">{checked.size}</span>
          {bulkActions.map((a) => (
            <GhostIcon key={a.label} label={a.label} icon={a.icon} onClick={() => perform(a, checkedIds)} />
          ))}
          <DropdownMenu>
            <DropdownMenu.Trigger render={<Button variant="ghost" size="sm" shape="square" aria-label="Label" icon={<TagIcon />} />} />
            <DropdownMenu.Content>
              <DropdownMenu.RadioGroup value="" onValueChange={(v) => bulk({ action: "label", label_id: v || null }, "Label changed")}>
                <DropdownMenu.Label>Label</DropdownMenu.Label>
                <DropdownMenu.RadioItem value="">None</DropdownMenu.RadioItem>
                {labels.map((l) => (
                  <DropdownMenu.RadioItem key={l.id} value={l.id}>
                    {l.name}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu>
          <GhostIcon label="Mark read" icon={<ChecksIcon />} onClick={() => bulk({ action: "read" }, "Marked read")} />
          <GhostIcon label="Mark unread" icon={<EnvelopeOpenIcon />} onClick={() => bulk({ action: "unread" }, "Marked unread")} />
          <GhostIcon label={allChecked ? "Clear selection" : "Select all"} icon={<CheckIcon />} onClick={() => setChecked(allChecked ? new Set() : new Set(ids))} />
          <GhostIcon label="Close selection" icon={<XIcon />} onClick={() => setChecked(new Set())} />
        </div>
      )}
      <Confirm
        open={!!doomed}
        onClose={() => setDoomed(null)}
        onConfirm={() => runAndDeselect(ACTIONS.delete, doomed!)}
        title={doomed && doomed.length > 1 ? `Delete ${doomed.length} conversations permanently?` : "Delete permanently?"}
        action="Delete"
      >
        The mail and its attachments are gone for good.
      </Confirm>
    </div>
  );
}
