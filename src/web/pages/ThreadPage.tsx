import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { Address, Message, ThreadSummary } from "@shared/types";
import {
  ArrowBendDoubleUpLeftIcon,
  ArrowBendUpLeftIcon,
  ArrowBendUpRightIcon,
  ArrowLeftIcon,
  CaretDownIcon,
  EnvelopeOpenIcon,
  PaperclipIcon,
  StarIcon,
  TagIcon,
} from "@phosphor-icons/react";
import { Banner, Button, DropdownMenu, SkeletonLine, Tooltip, cn } from "@cloudflare/kumo";
import { useThread, useMe, keys } from "../api";
import { useThreadActions } from "../lib/thread-actions";
import { ACTIONS, folderActions, type ActionDef } from "../lib/actions";
import { useQueryClient } from "@tanstack/react-query";
import { useKeys } from "../lib/keys";
import { useGroups, useFilters } from "../components/Shell";
import { useCompose } from "../App";
import { fmtFull, fmtDate, fmtSize, fmtTime, unsubscribeTarget } from "../lib/format";
import { escapeHtml } from "@shared/html";
import { mailboxDomain } from "../lib/domains";
import { Confirm } from "../components/Confirm";
import { DomainTile } from "../components/DomainTile";
import { HtmlBody } from "../components/HtmlBody";
import type { ComposeSeed } from "../components/Composer";

function AttachmentChip({ m, a }: { m: Message; a: Message["attachments"][number] }) {
  if (a.is_inline) return null;
  return (
    <a
      href={`/api/messages/${m.id}/attachments/${a.id}`}
      className="inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md border border-kumo-line px-2 text-xs hover:bg-kumo-tint"
      download={a.filename}
    >
      <PaperclipIcon className="size-3 text-kumo-subtle" />
      <span className="truncate">{a.filename}</span>
      <span className="text-kumo-subtle tabular-nums">{fmtSize(a.size)}</span>
    </a>
  );
}

function MessageCard({ m, open, onToggle, mailbox }: { m: Message; open: boolean; onToggle: () => void; mailbox: string }) {
  // The "to" line only adds info when recipients go beyond this mailbox, or there's a cc.
  const otherTo = m.to.filter((a) => a.email.toLowerCase() !== mailbox.toLowerCase());
  const showTo = otherTo.length > 0 || m.cc.length > 0 || m.to.length === 0;
  return (
    <div className="border-b border-kumo-line last:border-0">
      <button className="flex w-full items-baseline gap-2 px-4 py-2.5 text-left hover:bg-kumo-tint" onClick={onToggle} aria-expanded={open}>
        <span className="min-w-0 flex-1">
          <span className={cn("text-sm", m.unread && "font-semibold")}>{m.from.name || m.from.email}</span>
          {m.from.name && <span className="ml-2 font-mono text-xs text-kumo-subtle">{m.from.email}</span>}
          {!open && <span className="mt-0.5 block truncate text-xs text-kumo-subtle">{m.snippet}</span>}
        </span>
        <span className="shrink-0 text-xs text-kumo-subtle tabular-nums">{fmtTime(m.date)}</span>
        <CaretDownIcon className={cn("size-3.5 text-kumo-subtle transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="px-4 pb-4">
          {showTo && (
            <div className="mb-2 font-mono text-xs text-kumo-subtle">
              to {m.to.map((a) => a.email).join(", ") || "me"}
              {m.cc.length > 0 && <> · cc {m.cc.map((a) => a.email).join(", ")}</>}
            </div>
          )}
          <HtmlBody html={m.html_body} text={m.text_body} trackers={m.trackers} />
          {m.attachments.some((a) => !a.is_inline) && (
            <div className="mt-3 flex flex-wrap gap-1.5">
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
  const compose = useCompose();
  const groups = useGroups();
  const filters = useFilters();
  const qc = useQueryClient();
  const me = useMe();
  const t = useThread(id);
  const { act, run } = useThreadActions();
  const [openIds, setOpenIds] = useState<Set<string> | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const folder = loc.pathname.match(/^\/(inbox|sent|archive|spam|trash|search)\//)?.[1] ?? "inbox";
  const listPath = folder === "inbox" ? "/" : folder === "search" ? "/search" : `/${folder}`;
  const back = () => nav(`${listPath}${loc.search}`);

  const detail = t.data;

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

  const leaveWith = (a: ActionDef) => {
    const next = nextThreadId();
    run({ ...a.action, ids: [id!] }, a.toast, () => advance(next));
  };
  const doAct = (a: ActionDef) => (a === ACTIONS.delete ? setConfirmDel(true) : leaveWith(a));
  const markUnread = () => run({ ids: [id!], action: "unread" }, "Marked unread", () => window.innerWidth < 1024 && back());

  useKeys({
    j: () => gotoDelta(1),
    k: () => gotoDelta(-1),
    r: () => detail && compose.open(replySeed("reply")),
    a: () => detail && compose.open(replySeed("all")),
    f: () => detail && compose.open(replySeed("forward")),
    e: () => detail && doAct(ACTIONS.archive),
    "#": () => detail && doAct(ACTIONS.trash),
    "!": () => detail && doAct(ACTIONS.spam),
    u: markUnread,
    s: () => detail && run({ ids: [id!], action: "important", on: !detail.important }, detail.important ? "Removed from Needs attention" : "Marked Needs attention"),
    Escape: back,
  });

  // Unread messages start expanded, plus the latest (which stays collapsible after that).
  const open = openIds ?? new Set((detail?.messages ?? []).filter((m, i, arr) => m.unread || i === arr.length - 1).map((m) => m.id));
  const toggle = (mid: string) =>
    setOpenIds((s) => {
      const n = new Set(s ?? open);
      n.has(mid) ? n.delete(mid) : n.add(mid);
      return n;
    });

  const myEmails = useMemo(() => new Set((me.data?.mailboxes ?? []).map((m) => m.email.toLowerCase())), [me.data]);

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
    const target = incoming && (incoming.reply_to ? { email: incoming.reply_to, name: incoming.from.name } : incoming.from);
    const to: Address[] = target && notMe(target) ? [target] : !incoming ? last.to.filter(notMe) : [];
    // Reply all on a thread I started keeps the Cc of my last message (source = incoming or last).
    const ccSource = incoming ?? last;
    const others =
      mode === "all"
        ? [...ccSource.to, ...ccSource.cc].filter((a, i, all) => {
            const e = a.email.toLowerCase();
            return notMe(a) && !to.some((t) => t.email.toLowerCase() === e) && all.findIndex((x) => x.email.toLowerCase() === e) === i;
          })
        : [];
    const who = ccSource.from.name || ccSource.from.email;
    return {
      kind: "reply",
      mailbox_id: detail.mailbox_id,
      thread_id: detail.id,
      reply_to_message_id: ccSource.id,
      to,
      cc: others,
      subject: /^(re|fw|fwd):\s*/i.test(detail.subject) ? detail.subject : `Re: ${detail.subject}`,
      quote: quoteOf(ccSource, `<div style="font-size:13px;color:#636a76">On ${escapeHtml(fmtDate(ccSource.date))}, ${escapeHtml(who)} wrote:</div>`),
    };
  };

  const unsub = detail?.messages.map((m) => m.list_unsubscribe).find(Boolean);
  const unsubT = unsub ? unsubscribeTarget(unsub) : null;
  const g = detail ? mailboxDomain(groups, detail.mailbox_id) : undefined;
  const mb = detail ? groups.flatMap((x) => x.mailboxes).find((m) => m.id === detail.mailbox_id) : undefined;
  const labels = me.data?.labels ?? [];

  if (t.isLoading)
    return (
      <div className="space-y-4 p-6">
        <SkeletonLine className="h-6 w-1/2" />
        <SkeletonLine className="h-24 w-full" />
        <SkeletonLine className="h-24 w-full" />
      </div>
    );
  if (t.isError || !detail)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8">
        <Banner variant="error" title="Couldn't open this conversation" size="sm" />
        <Button variant="outline" size="sm" onClick={back}>Back to list</Button>
      </div>
    );

  const actions = folderActions(detail.folder);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Toolbar */}
      <div className="flex h-11 shrink-0 items-center gap-0.5 border-b border-kumo-line px-2" role="toolbar" aria-label="Conversation actions">
        <Button variant="ghost" shape="square" size="sm" className="lg:hidden" aria-label="Back" icon={<ArrowLeftIcon />} onClick={back} />
        {detail.folder === "spam" || detail.folder === "trash"
          ? actions.map((a) => (
              <Button key={a.label} variant="ghost" size="sm" onClick={() => doAct(a)}>{a.label}</Button>
            ))
          : actions.map((a) => (
              <Tooltip key={a.label} content={a.label} render={<Button variant="ghost" shape="square" size="sm" aria-label={a.label} icon={a.icon} onClick={() => doAct(a)} />} />
            ))}
        <DropdownMenu>
          <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" size="sm" aria-label="Labels" icon={<TagIcon />} />} />
          <DropdownMenu.Content>
            <DropdownMenu.RadioGroup
              value={detail.label_id ?? ""}
              onValueChange={(v) => run({ ids: [id!], action: "label", label_id: v || null }, v ? "Labelled" : "Label removed")}
            >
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
        <Tooltip
          content="Needs attention"
          render={
            <Button
              variant="ghost"
              shape="square"
              size="sm"
              aria-label="Needs attention"
              aria-pressed={detail.important}
              icon={<StarIcon weight={detail.important ? "fill" : "regular"} />}
              className={cn(detail.important && "text-kumo-default")}
              onClick={() => run({ ids: [id!], action: "important", on: !detail.important }, detail.important ? "Removed from Needs attention" : "Marked Needs attention")}
            />
          }
        />
        <Tooltip content="Mark unread" render={<Button variant="ghost" shape="square" size="sm" aria-label="Mark unread" icon={<EnvelopeOpenIcon />} onClick={markUnread} />} />
        {unsubT && (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto text-kumo-subtle"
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
        <div className="flex items-start gap-3 px-4 pt-4 pb-2">
          {g && <DomainTile name={g.name} index={groups.indexOf(g)} size={20} className="mt-1" />}
          <div className="min-w-0 flex-1">
            <h1 className="text-xl leading-6 font-semibold">{detail.subject || "(no subject)"}</h1>
            {mb && <div className="mt-1 font-mono text-xs text-kumo-subtle">{mb.email}</div>}
          </div>
        </div>

        {detail.folder === "spam" && (detail.sender?.status === "blocked" || detail.spam_score != null) && (
          <div className="mx-4 mb-2">
            <Banner
              variant="secondary"
              size="sm"
              title={detail.sender?.status === "blocked" ? "You blocked this sender. New mail from them goes to spam." : "The spam filter filed this here."}
            />
          </div>
        )}

        <div>
          {detail.messages.map((m) => (
            <MessageCard key={m.id} m={m} open={open.has(m.id)} onToggle={() => toggle(m.id)} mailbox={mb?.email ?? ""} />
          ))}
        </div>

        {/* Inline reply */}
        <div className="flex flex-wrap gap-2 p-4">
          <Button variant="outline" size="sm" icon={<ArrowBendUpLeftIcon />} onClick={() => compose.open(replySeed("reply"))}>Reply</Button>
          <Button variant="outline" size="sm" icon={<ArrowBendDoubleUpLeftIcon />} onClick={() => compose.open(replySeed("all"))}>Reply all</Button>
          <Button variant="outline" size="sm" icon={<ArrowBendUpRightIcon />} onClick={() => compose.open(replySeed("forward"))}>Forward</Button>
        </div>
      </div>

      <Confirm open={confirmDel} onClose={() => setConfirmDel(false)} onConfirm={() => leaveWith(ACTIONS.delete)} title="Delete permanently?" action="Delete">
        The conversation and its attachments are gone for good.
      </Confirm>
    </div>
  );
}
