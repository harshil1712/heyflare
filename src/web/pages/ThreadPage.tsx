import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { Address, Message, ThreadDetail, ThreadSummary } from "@shared/types";
import {
  Archive, ArrowLeft, Check, ChevronDown, Flag, Forward, MailOpen, Paperclip, Reply, ReplyAll, Star, Tag, Trash2, Undo2,
} from "lucide-react";
import { useThread, useThreadAction, useMe, keys, snapshotThreads, undoActions } from "../api";
import { useActionToast } from "../components/ThreadList";
import { useQueryClient } from "@tanstack/react-query";
import { useKeys } from "../lib/keys";
import { useGroups, useFilters } from "../components/Shell";
import { useCompose } from "../App";
import { cn } from "@/lib/utils";
import { fmtFull, fmtDate, fmtSize, fmtTime, unsubscribeTarget, escapeHtml } from "../lib/format";
import { mailboxDomain } from "../lib/domains";
import { DomainTile } from "../components/DomainTile";
import { HtmlBody } from "../components/HtmlBody";
import { Popover, Menu, MenuItem, MenuLabel } from "../components/Menu";
import { Confirm } from "../components/Modal";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "../components/Toast";
import type { ComposeSeed } from "../components/Composer";

function AttachmentChip({ m, a }: { m: Message; a: Message["attachments"][number] }) {
  if (a.is_inline) return null;
  return (
    <a
      href={`/api/messages/${m.id}/attachments/${a.id}`}
      className="inline-flex items-center gap-1.5 h-7 rounded-md border border-border px-2 text-xs hover:bg-accent max-w-56"
      download={a.filename}
    >
      <Paperclip className="size-3 text-muted-foreground" />
      <span className="truncate">{a.filename}</span>
      <span className="text-muted-foreground tnum">{fmtSize(a.size)}</span>
    </a>
  );
}

function MessageCard({ m, open, onToggle, mailbox }: { m: Message; open: boolean; onToggle: () => void; mailbox: string }) {
  // The "to" line only adds info when recipients go beyond this mailbox, or there's a cc.
  const otherTo = m.to.filter((a) => a.email.toLowerCase() !== mailbox.toLowerCase());
  const showTo = otherTo.length > 0 || m.cc.length > 0 || m.to.length === 0;
  return (
    <div className="border-b border-border last:border-0">
      <button className="w-full flex items-baseline gap-2 px-4 py-2.5 text-left hover:bg-secondary/40" onClick={onToggle} aria-expanded={open}>
        <span className="flex-1 min-w-0">
          <span className={cn("text-[13px]", m.unread && "font-semibold")}>{m.from.name || m.from.email}</span>
          {m.from.name && <span className="text-xs text-muted-foreground font-mono ml-2">{m.from.email}</span>}
          {!open && <span className="block text-xs text-muted-foreground truncate mt-0.5">{m.snippet}</span>}
        </span>
        <span className="text-xs tnum text-muted-foreground shrink-0">{fmtTime(m.date)}</span>
        <ChevronDown className={cn("size-3.5 text-muted-foreground transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="px-4 pb-4">
          {showTo && (
            <div className="text-xs text-muted-foreground mb-2 font-mono">
              to {m.to.map((a) => a.email).join(", ") || "me"}
              {m.cc.length > 0 && <> · cc {m.cc.map((a) => a.email).join(", ")}</>}
            </div>
          )}
          <HtmlBody html={m.html_body} text={m.text_body} trackers={m.trackers} />
          {m.attachments.some((a) => !a.is_inline) && (
            <div className="flex flex-wrap gap-1.5 mt-3">
              {m.attachments.map((a) => <AttachmentChip key={a.id} m={m} a={a} />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function ThreadPage({ id }: { id?: string }) {
  const params = new URLSearchParams(useLocation().search);
  const nav = useNavigate();
  const loc = useLocation();
  const { toast } = useToast();
  const compose = useCompose();
  const groups = useGroups();
  const filters = useFilters();
  const qc = useQueryClient();
  const me = useMe();
  const t = useThread(id);
  const act = useThreadAction();
  const [openIds, setOpenIds] = useState<Set<string> | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const folder = loc.pathname.match(/^\/(inbox|sent|archive|spam|trash|search)\//)?.[1] ?? "inbox";
  const listPath = folder === "inbox" ? "/" : folder === "search" ? "/search" : `/${folder}`;
  const back = () => nav(`${listPath}${loc.search}`);

  const detail = t.data;
  const fire = useActionToast();
  const fireRef = useRef(fire);
  fireRef.current = fire;

  // Opening an unread conversation marks it read — once, so a later "unread" or new mail isn't undone.
  const didRead = useRef(false);
  useEffect(() => {
    if (detail?.unread && !didRead.current) {
      didRead.current = true;
      void act.mutateAsync({ ids: [id!], action: "read" }).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.id, detail?.unread]);

  // Neighbouring rows in the current list for j/k and advance-after-action.
  const listFlat = (): ThreadSummary[] => {
    if (folder === "search") {
      const q = params.get("q") ?? "";
      const out: ThreadSummary[] = [];
      for (const [, data] of qc.getQueriesData<{ pages: { threads: ThreadSummary[] }[] }>({ queryKey: keys.search(q) }))
        for (const p of data?.pages ?? []) out.push(...p.threads);
      return out;
    }
    const key = keys.threads(folder, `${filters.mailbox ?? ""}/${filters.domain ?? ""}`, filters.label ?? "", filters.unread ?? "");
    const data = qc.getQueryData<{ pages: { important?: ThreadSummary[]; threads: ThreadSummary[] }[] }>(key);
    return data?.pages.flatMap((p) => [...(p.important ?? []), ...p.threads]) ?? [];
  };
  const gotoDelta = (d: number) => {
    const flat = listFlat();
    const i = flat.findIndex((x) => x.id === id);
    const next = flat[i + d];
    if (next) nav(`/${folder}/t/${next.id}${loc.search}`);
  };

  useKeys({
    j: () => gotoDelta(1),
    k: () => gotoDelta(-1),
    r: () => detail && compose.open(replySeed("reply")),
    a: () => detail && compose.open(replySeed("all")),
    f: () => detail && compose.open(replySeed("forward")),
    e: () => detail && doAct({ ids: [id!], action: "move", folder: "archive" }, "Archived"),
    "#": () => detail && doAct({ ids: [id!], action: "move", folder: "trash" }, "Moved to trash"),
    "!": () => detail && doAct({ ids: [id!], action: "spam" }, "Marked as spam"),
    u: () => {
      if (!detail) return;
      void act.mutateAsync({ ids: [id!], action: "unread" }).then(
        () => {
          toast("Marked unread");
          if (window.innerWidth < 1024) back();
        },
        (e) => toast((e as Error).message, { kind: "error" })
      );
    },
    s: () => detail && fire({ ids: [id!], action: "important", on: !detail.important }, detail.important ? "Removed from Needs attention" : "Marked Needs attention"),
    Escape: back,
  });
  // Unread messages start expanded, plus the latest.
  const open = openIds ?? new Set((detail?.messages ?? []).filter((m, i, arr) => m.unread || i === arr.length - 1).map((m) => m.id));
  const toggle = (mid: string) =>
    setOpenIds((s) => {
      const n = new Set(s ?? open);
      n.has(mid) ? n.delete(mid) : n.add(mid);
      return n;
    });

  const myEmails = useMemo(() => new Set((me.data?.mailboxes ?? []).map((m) => m.email.toLowerCase())), [me.data]);

  // After the thread leaves the list, open the row that followed it — computed BEFORE
  // the optimistic removal, so index -1 never collapses to the first row.
  const nextThreadId = () => {
    const flat = listFlat();
    const i = flat.findIndex((x) => x.id === id);
    return (flat[i + 1] ?? flat[i - 1])?.id ?? null;
  };
  const advance = (next: string | null) => {
    if (window.innerWidth < 1024) return back();
    if (next) nav(`/${folder}/t/${next}${loc.search}`);
    else back();
  };

  const doAct = (a: { ids: string[]; action: "move" | "delete" | "spam" | "not_spam" | "read" | "unread" | "label" | "important"; folder?: "inbox" | "archive" | "trash"; label_id?: string | null; on?: boolean }, msg: string) => {
    const leaves = ["move", "delete", "spam", "not_spam"].includes(a.action);
    const next = leaves ? nextThreadId() : null;
    const prev = snapshotThreads(qc, a.ids);
    if (detail && !prev.has(id!)) prev.set(id!, detail);
    const undos = undoActions(a, prev);
    void act.mutateAsync(a).then(
      () => {
        toast(
          msg,
          undos.length
            ? { action: { label: "Undo", onClick: () => { for (const u of undos) void act.mutateAsync(u).catch(() => {}); } } }
            : undefined
        );
        if (leaves) advance(next);
      },
      (e) => toast((e as Error).message, { kind: "error" })
    );
  };

  const quoteOf = (m: Message, header: string) => `${header}${m.html_body || `<div style="white-space:pre-wrap">${escapeHtml(m.text_body ?? "")}</div>`}`;

  const replySeed = (mode: "reply" | "all" | "forward"): ComposeSeed => {
    if (!detail) return {};
    const last = detail.messages[detail.messages.length - 1]!;
    if (mode === "forward") {
      // A new conversation: no thread_id; the original's attachments are copied onto the draft.
      const fwdHeader = `<div style="font-size:13px;color:#636a76">` +
        `<div>---------- Forwarded message ----------</div>` +
        `<div>From: ${escapeHtml(last.from.name ? `${last.from.name} <${last.from.email}>` : last.from.email)}</div>` +
        `<div>Date: ${escapeHtml(fmtFull(last.date))}</div>` +
        `<div>Subject: ${escapeHtml(last.subject ?? detail.subject)}</div>` +
        `<div>To: ${escapeHtml(last.to.map((a) => a.name ? `${a.name} <${a.email}>` : a.email).join(", "))}</div>` +
        `</div>`;
      return {
        kind: "forward",
        mailbox_id: detail.mailbox_id,
        subject: /^(re|fw|fwd):\s*/i.test(detail.subject) ? detail.subject : `Fwd: ${detail.subject}`,
        to: [],
        quote: quoteOf(last, fwdHeader),
        copy_attachments_from: last.id,
      };
    }
    // Replies go to the latest incoming message's Reply-To (else From) — never to one of my own mailboxes.
    const incoming = [...detail.messages].reverse().find((m) => !m.is_from_me);
    const notMe = (a: Address) => !myEmails.has(a.email.toLowerCase());
    const target: Address | undefined = incoming
      ? (() => {
          const rt = incoming.reply_to.trim();
          if (!rt) return incoming.from;
          const email = (rt.match(/<([^>]+)>/)?.[1] ?? rt).trim().toLowerCase();
          return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email, name: incoming.from.name } : incoming.from;
        })()
      : undefined;
    const to: Address[] = target && notMe(target) ? [target] : !incoming ? last.to.filter(notMe) : [];
    const others =
      mode === "all" && incoming
        ? [...incoming.to, ...incoming.cc].filter((a) => notMe(a) && a.email.toLowerCase() !== (target?.email ?? incoming.from.email).toLowerCase())
        : [];
    const quoteSrc = incoming ?? last;
    const who = quoteSrc.from.name || quoteSrc.from.email;
    return {
      kind: "reply",
      mailbox_id: detail.mailbox_id,
      lockMailbox: true,
      thread_id: detail.id,
      reply_to_message_id: quoteSrc.id,
      to,
      cc: others,
      subject: /^(re|fw|fwd):\s*/i.test(detail.subject) ? detail.subject : `Re: ${detail.subject}`,
      quote: quoteOf(quoteSrc, `<div style="font-size:13px;color:#636a76">On ${escapeHtml(fmtDate(quoteSrc.date))}, ${escapeHtml(who)} wrote:</div>`),
    };
  };

  const unsub = detail?.messages.map((m) => m.list_unsubscribe).find(Boolean);
  const unsubT = unsub ? unsubscribeTarget(unsub) : null;
  const g = detail ? mailboxDomain(groups, detail.mailbox_id) : undefined;
  const mb = detail ? groups.flatMap((x) => x.mailboxes).find((m) => m.id === detail.mailbox_id) : undefined;
  const labels = me.data?.labels ?? [];

  if (t.isLoading)
    return (
      <div className="p-6 space-y-4">
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  if (t.isError || !detail)
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 p-8">
        <p className="text-sm text-muted-foreground">Couldn't open this conversation.</p>
        <Button variant="outline" size="sm" onClick={back}>Back to list</Button>
      </div>
    );

  const tb = "hit p-2 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground";

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div className="flex items-center gap-0.5 h-11 px-2 border-b border-border shrink-0" role="toolbar" aria-label="Conversation actions">
        <button className={cn(tb, "lg:hidden")} aria-label="Back" onClick={back}>
          <ArrowLeft className="size-4" />
        </button>
        {detail.folder === "spam" ? (
          <>
            <Button variant="ghost" size="sm" onClick={() => doAct({ ids: [id!], action: "not_spam" }, "Moved to inbox — sender allowed")}>Not spam</Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDel(true)}>Delete permanently</Button>
          </>
        ) : detail.folder === "trash" ? (
          <>
            <Button variant="ghost" size="sm" onClick={() => doAct({ ids: [id!], action: "move", folder: "inbox" }, "Moved to inbox")}>Move to inbox</Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDel(true)}>Delete permanently</Button>
          </>
        ) : (
          <>
            <button className={tb} aria-label="Archive" title="Archive" onClick={() => doAct({ ids: [id!], action: "move", folder: "archive" }, "Archived")}>
              <Archive className="size-4" />
            </button>
            <button className={tb} aria-label="Mark as spam" title="Mark as spam" onClick={() => doAct({ ids: [id!], action: "spam" }, "Marked as spam")}>
              <Flag className="size-4" />
            </button>
            <button className={tb} aria-label="Move to trash" title="Move to trash" onClick={() => doAct({ ids: [id!], action: "move", folder: "trash" }, "Moved to trash")}>
              <Trash2 className="size-4" />
            </button>
          </>
        )}
        <Popover
          trigger={({ open }) => (
            <button className={cn(tb, open && "bg-accent")} aria-label="Labels" title="Labels">
              <Tag className="size-4" />
            </button>
          )}
        >
          {(close) => (
            <Menu>
              <MenuLabel>Label</MenuLabel>
              <MenuItem checked={!detail.label_id} onClick={() => { fire({ ids: [id!], action: "label", label_id: null }, "Label removed"); close(); }}>None</MenuItem>
              {labels.map((l) => (
                <MenuItem key={l.id} checked={detail.label_id === l.id} onClick={() => { fire({ ids: [id!], action: "label", label_id: l.id }, `Labelled ${l.name}`); close(); }}>{l.name}</MenuItem>
              ))}
            </Menu>
          )}
        </Popover>
        <button
          className={cn(tb, detail.important && "text-foreground")}
          aria-label="Needs attention"
          aria-pressed={detail.important}
          title="Needs attention"
          onClick={() => fire({ ids: [id!], action: "important", on: !detail.important }, detail.important ? "Removed from Needs attention" : "Marked Needs attention")}
        >
          <Star className={cn("size-4", detail.important && "fill-foreground")} />
        </button>
        <button className={tb} aria-label="Mark unread" title="Mark unread" onClick={() => { act.mutate({ ids: [id!], action: "unread" }); if (window.innerWidth < 1024) back(); }}>
          <MailOpen className="size-4" />
        </button>
        {unsubT && (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto text-muted-foreground"
            onClick={() => {
              if (unsubT.url) window.open(unsubT.url, "_blank", "noopener,noreferrer");
              else if (unsubT.mailto) compose.open({ mailbox_id: detail.mailbox_id, to: [{ email: unsubT.mailto, name: "" }], subject: "unsubscribe" });
            }}
          >
            Unsubscribe
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="px-4 pt-4 pb-2 flex items-start gap-3">
          {g && <DomainTile name={g.name} index={groups.indexOf(g)} size={20} className="mt-1" />}
          <div className="flex-1 min-w-0">
            <h1 className="text-[20px] leading-6 font-semibold">{detail.subject || "(no subject)"}</h1>
            {mb && <div className="text-xs text-muted-foreground mt-1 font-mono">{mb.email}</div>}
          </div>
        </div>

        {/* Spam banner */}
        {detail.folder === "spam" && (
          <div className="mx-4 mb-2 rounded-md border border-border bg-secondary px-3 py-2 text-[13px] text-muted-foreground">
            {detail.sender?.status === "blocked"
              ? "You blocked this sender. New mail from them goes to spam."
              : detail.spam_score != null
                ? "The spam filter filed this here."
                : null}
          </div>
        )}

        <div>
          {detail.messages.map((m, i) => (
            <MessageCard key={m.id} m={m} open={open.has(m.id) || i === detail.messages.length - 1} onToggle={() => toggle(m.id)} mailbox={mb?.email ?? ""} />
          ))}
        </div>

        {/* Inline reply */}
        <div className="p-4 flex flex-wrap gap-2">
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => compose.open(replySeed("reply"))}>
            <Reply className="size-4" /> Reply
          </Button>
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => compose.open(replySeed("all"))}>
            <ReplyAll className="size-4" /> Reply all
          </Button>
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => compose.open(replySeed("forward"))}>
            <Forward className="size-4" /> Forward
          </Button>
        </div>
      </div>

      <Confirm
        open={confirmDel}
        onClose={() => setConfirmDel(false)}
        onConfirm={() => doAct({ ids: [id!], action: "delete" }, "Deleted")}
        title="Delete permanently?"
        body="This removes the conversation and its attachments for good."
        confirmLabel="Delete"
      />
    </div>
  );
}
