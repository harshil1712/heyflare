import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Address, Draft } from "@shared/types";
import { Bold, CalendarClock, ChevronDown, Check, Italic, Link2, List, ListOrdered, Paperclip, Quote, RemoveFormatting, Send, Trash2, Underline, X } from "lucide-react";
import { api, ApiError, keys, useMe } from "../api";
import { useCompose } from "../App";
import { cn } from "@/lib/utils";
import { fmtSize, textToHtml } from "../lib/format";
import { mailboxById, mailboxDomain } from "../lib/domains";
import { useGroups, useFilters } from "./Shell";
import { DomainTile } from "./DomainTile";
import { AddressInput } from "./AddressInput";
import { sanitizeEmailHtml } from "./HtmlBody";
import { Popover, Menu, MenuItem, MenuLabel } from "./Menu";
import { DateTimePicker } from "./DatePicker";
import { Sheet, Confirm } from "./Modal";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Input } from "@/components/ui/input";
import { useToast } from "./Toast";

export interface ComposeSeed {
  draft?: Draft;
  mailbox_id?: string;
  /** Replies: From is locked to the mailbox that owns the thread. */
  lockMailbox?: boolean;
  kind?: "reply" | "forward";
  thread_id?: string;
  reply_to_message_id?: string;
  to?: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject?: string;
  /** Sanitized HTML of the message being replied to / forwarded — shown behind a toggle and appended on save/send. */
  quote?: string;
  copy_attachments_from?: string;
}

interface AttState {
  id?: string;
  filename: string;
  mime_type?: string;
  size: number;
  progress?: number; // 0-100 while uploading
  error?: string;
}

type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved"; at: number } | { kind: "error"; message: string };

function savedLabel(s: SaveState, now: number): string {
  if (s.kind === "saving") return "Saving…";
  if (s.kind === "error") return "Couldn't save draft";
  if (s.kind === "saved") {
    const secs = Math.round((now - s.at) / 1000);
    if (secs < 8) return "Saved";
    if (secs < 60) return `Saved ${secs}s ago`;
    return `Saved ${Math.round(secs / 60)}m ago`;
  }
  return "";
}

function ToolButton({ label, onClick, children, active }: { label: string; onClick: () => void; children: ReactNode; active?: boolean }) {
  return (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} onMouseDown={(e) => e.preventDefault()} onClick={onClick} className={cn("text-muted-foreground hover:text-foreground", active && "bg-accent text-foreground")}>
      {children}
    </Button>
  );
}

const PALETTE = ["#2F6FDE", "#0F8A6D", "#B4540A", "#8B45C9", "#C0315E", "#0B7C93", "#6B6F1A", "#7A5230"];

export function Composer({ seed, onClose }: { seed: ComposeSeed; onClose: () => void }) {
  const groups = useGroups();
  const me = useMe();
  const filters = useFilters();
  const qc = useQueryClient();
  const { toast, push } = useToast();
  const compose = useCompose();

  const allMailboxes = useMemo(() => groups.flatMap((g) => g.mailboxes), [groups]);
  const draft = seed.draft;
  // A reopened draft that belongs to a thread is a reply — From stays locked.
  const isReply = seed.kind === "reply" || !!seed.reply_to_message_id || !!draft?.thread_id;
  const title = draft ? "Edit draft" : seed.kind === "reply" ? "Reply" : seed.kind === "forward" ? "Forward" : "New message";

  const defaultMailbox = useMemo(() => {
    if (seed.mailbox_id) return seed.mailbox_id;
    if (filters.mailbox) return filters.mailbox;
    if (filters.domain) return groups.find((g) => g.id === filters.domain)?.mailboxes[0]?.id;
    try {
      const last = localStorage.getItem("heyflare.lastFrom");
      if (last && allMailboxes.some((m) => m.id === last)) return last;
    } catch { /* ignore */ }
    return allMailboxes[0]?.id;
  }, [seed.mailbox_id, filters.mailbox, filters.domain, groups, allMailboxes]);

  const [mailboxId, setMailboxId] = useState<string | undefined>(draft?.mailbox_id ?? defaultMailbox);
  const [to, setTo] = useState<Address[]>(draft?.to ?? seed.to ?? []);
  const [cc, setCc] = useState<Address[]>(draft?.cc ?? seed.cc ?? []);
  const [bcc, setBcc] = useState<Address[]>(draft?.bcc ?? seed.bcc ?? []);
  const [showCcBcc, setShowCcBcc] = useState(!!(draft?.cc.length || draft?.bcc.length || seed.cc?.length || seed.bcc?.length));
  const [subject, setSubject] = useState(draft?.subject ?? seed.subject ?? "");
  const [atts, setAtts] = useState<AttState[]>(draft?.attachments ?? []);
  const [draftId, setDraftId] = useState<string | null>(draft?.id ?? null);
  const [includeQuote, setIncludeQuote] = useState(true);
  const [showQuote, setShowQuote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [schedOpen, setSchedOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [ask, setAsk] = useState<null | "discard" | "subject">(null);
  const [dragging, setDragging] = useState(false);
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const [nowTick, setNowTick] = useState(Date.now());
  const [bodyVersion, setBodyVersion] = useState(0);

  const bodyRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const savedRange = useRef<Range | null>(null);
  const dirty = useRef(false);
  const touched = useRef(false);
  const draftIdRef = useRef<string | null>(draft?.id ?? null);
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  const sigFor = useCallback((id?: string) => (id ? (mailboxById(groups, id)?.signature ?? "") : ""), [groups]);

  const domainIdx = useMemo(() => {
    const g = groups.find((x) => x.mailboxes.some((m) => m.id === mailboxId));
    return g ? groups.indexOf(g) : 0;
  }, [groups, mailboxId]);
  const edgeColor = groups.length ? PALETTE[domainIdx % PALETTE.length] : "transparent";

  // Latest field values — serialized saves read these, not a stale closure.
  const fields = useRef({ mailboxId, to, cc, bcc, subject });
  fields.current = { mailboxId, to, cc, bcc, subject };
  const attsRef = useRef(atts);
  attsRef.current = atts;

  const quoteHtml = useMemo(() => (seed.quote ? sanitizeEmailHtml(seed.quote) : ""), [seed.quote]);

  const applySignature = useCallback((el: HTMLElement, sig: string) => {
    let sigEl = el.querySelector<HTMLElement>("[data-signature]");
    if (sig) {
      const inner = textToHtml(sig);
      if (sigEl) sigEl.innerHTML = inner;
      else {
        sigEl = document.createElement("div");
        sigEl.setAttribute("data-signature", "");
        sigEl.innerHTML = inner;
        el.appendChild(sigEl);
      }
    } else if (sigEl) sigEl.remove();
  }, []);

  // Initial body: stored draft HTML (sanitized) or a fresh empty body + signature block.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    el.innerHTML = draft ? sanitizeEmailHtml(draft.body_html) : "";
    if (!draft) applySignature(el, sigFor(mailboxId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A forward of a message with attachments saves right away so the copied
  // originals show up in the composer immediately.
  useEffect(() => {
    if (seed.copy_attachments_from && !draftIdRef.current) void saveDraft().catch((e) => toast((e as Error).message, { kind: "error" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (isReply) {
      const t = setTimeout(() => {
        const el = bodyRef.current;
        if (!el) return;
        el.focus();
        const r = document.createRange();
        r.setStart(el, 0);
        r.collapse(true);
        const s = window.getSelection();
        s?.removeAllRanges();
        s?.addRange(r);
      }, 60);
      return () => clearTimeout(t);
    }
  }, [isReply]);

  useEffect(() => {
    if (save.kind !== "saved") return;
    const i = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(i);
  }, [save.kind]);

  const bodyHtml = useCallback(() => {
    let html = bodyRef.current?.innerHTML ?? "";
    if (includeQuote && quoteHtml) {
      // Forwards append the original as-is (.hey-forward is never auto-collapsed when read).
      html += seed.kind === "forward"
        ? `<div class="hey-forward">${quoteHtml}</div>`
        : `<div class="hey-quote"><blockquote style="border-left:2px solid #e4e7ec;margin:1em 0;padding-left:1em;color:#636a76">${quoteHtml}</blockquote></div>`;
    }
    return html;
  }, [includeQuote, quoteHtml]);

  const isEmpty = useCallback(() => {
    const el = bodyRef.current;
    const txt = ((el?.innerText ?? "") || "").trim();
    const sigTxt = sigFor(fields.current.mailboxId).replace(/<[^>]+>/g, "").trim();
    const bodyEmpty = !txt || txt === sigTxt;
    const f = fields.current;
    return bodyEmpty && !f.subject.trim() && !f.to.length && !f.cc.length && !f.bcc.length && !attsRef.current.length;
  }, [sigFor]);

  /** One save at a time; each pass writes the *current* fields, so nothing goes stale. */
  const saveDraft = useCallback((force = false): Promise<string | null> => {
    const job = chain.current.then(async (): Promise<string | null> => {
      const f = fields.current;
      if (!f.mailboxId) return null;
      if (!force && isEmpty()) return draftIdRef.current;
      setSave({ kind: "saving" });
      try {
        const payload = {
          mailbox_id: f.mailboxId,
          to: f.to,
          cc: f.cc,
          bcc: f.bcc,
          subject: f.subject,
          body_html: bodyHtml(),
          thread_id: seed.thread_id,
          reply_to_message_id: seed.reply_to_message_id,
        };
        let id = draftIdRef.current;
        if (!id) {
          const d = await api.post<Draft>("/api/drafts", { ...payload, copy_attachments_from: seed.copy_attachments_from });
          id = d.id;
          draftIdRef.current = id;
          setDraftId(id);
          if (d.attachments.length) setAtts((a) => [...a, ...d.attachments.filter((x) => !a.some((y) => y.id === x.id))]);
        } else {
          await api.patch(`/api/drafts/${id}`, payload);
        }
        dirty.current = false;
        setSave({ kind: "saved", at: Date.now() });
        setNowTick(Date.now());
        return id;
      } catch (e) {
        setSave({ kind: "error", message: (e as Error).message });
        throw e;
      }
    });
    chain.current = job.catch(() => undefined);
    return job;
  }, [bodyHtml, isEmpty, seed]);

  const markDirty = () => {
    dirty.current = true;
    touched.current = true;
    setBodyVersion((v) => v + 1);
  };

  // Autosave — debounce after edits once there's something worth saving.
  useEffect(() => {
    if (!dirty.current) return;
    const t = window.setTimeout(() => {
      if (dirty.current && !busy) void saveDraft().catch((e) => toast((e as Error).message, { kind: "error" }));
    }, 1500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mailboxId, to, cc, bcc, subject, bodyVersion, saveDraft, busy]);

  const exec = (cmd: string, val?: string) => {
    bodyRef.current?.focus();
    document.execCommand(cmd, false, val);
    markDirty();
  };

  /** From change swaps the signature block only; the body itself is untouched. */
  const pickMailbox = (id: string) => {
    setMailboxId(id);
    try { localStorage.setItem("heyflare.lastFrom", id); } catch { /* ignore */ }
    if (bodyRef.current) applySignature(bodyRef.current, sigFor(id));
    markDirty();
  };

  const upload = async (file: File) => {
    let id: string | null = null;
    touched.current = true;
    try {
      id = await saveDraft(true);
    } catch (e) {
      toast((e as Error).message, { kind: "error" });
      return;
    }
    if (!id) return;
    const tmp = crypto.randomUUID();
    setAtts((a) => [...a, { id: tmp, filename: file.name, size: file.size, progress: 0 }]);
    const fd = new FormData();
    fd.append("file", file);
    await new Promise<void>((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/drafts/${id}/attachments`);
      xhr.upload.onprogress = (e) => e.lengthComputable && setAtts((a) => a.map((x) => (x.id === tmp ? { ...x, progress: Math.round((e.loaded / e.total) * 100) } : x)));
      xhr.onload = () => {
        try {
          const j = JSON.parse(xhr.responseText || "{}");
          if (xhr.status < 300 && (j.attachment ?? j).id) {
            const att = j.attachment ?? j;
            setAtts((a) => a.map((x) => (x.id === tmp ? { ...x, id: att.id, filename: att.filename, mime_type: att.mime_type, size: att.size, progress: undefined } : x)));
          } else {
            setAtts((a) => a.map((x) => (x.id === tmp ? { ...x, progress: undefined, error: (j.error || "upload_failed").replace(/_/g, " ") } : x)));
          }
        } catch {
          setAtts((a) => a.map((x) => (x.id === tmp ? { ...x, progress: undefined, error: "upload failed" } : x)));
        }
        resolve();
      };
      xhr.onerror = () => {
        setAtts((a) => a.map((x) => (x.id === tmp ? { ...x, progress: undefined, error: "upload failed" } : x)));
        resolve();
      };
      xhr.send(fd);
    });
  };

  const addFiles = (files: FileList | File[] | null) => {
    if (!files) return;
    for (const f of Array.from(files)) void upload(f);
  };

  const removeAtt = async (att: AttState) => {
    touched.current = true;
    setAtts((a) => a.filter((x) => x.id !== att.id));
    if (draftId && att.id && att.progress === undefined) await api.del(`/api/drafts/${draftId}/attachments/${att.id}`).catch(() => {});
  };

  const waitForUploads = async (): Promise<boolean> => {
    for (let i = 0; i < 600; i++) {
      const pending = attsRef.current.some((a) => a.progress !== undefined);
      if (!pending) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    const failed = attsRef.current.find((a) => a.error);
    if (failed) {
      toast(`${failed.filename} failed to upload — remove it and try again.`, { kind: "error" });
      return false;
    }
    return true;
  };

  /** Watch a just-queued draft from its send_at: gone = sent, failed = tell the user. */
  const watchSent = useCallback((id: string, sendAt: number) => {
    const start = () => {
      const poll = async (n: number) => {
        try {
          const d = await api.get<Draft>(`/api/drafts/${id}`);
          if (d.status === "failed") {
            push({
              title: "Couldn't send.",
              body: d.error ?? "Unknown error",
              kind: "error",
              duration: 9000,
              action: { label: "Open draft", onClick: () => compose.open({ draft: d }) },
            });
            return;
          }
          if (n > 0) setTimeout(() => void poll(n - 1), 2000);
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) {
            toast("Sent", { kind: "success" });
            qc.invalidateQueries({ queryKey: ["threads"] });
            return;
          }
          if (n > 0) setTimeout(() => void poll(n - 1), 2000);
        }
      };
      void poll(30);
    };
    const wait = Math.max(0, sendAt - Date.now()) + 500;
    setTimeout(start, Math.min(wait, 70_000));
  }, [compose, push, qc, toast]);

  const doSend = async (sendAt?: number, skipSubjectCheck = false) => {
    if (!to.length && !cc.length && !bcc.length) return;
    if (!sendAt && !skipSubjectCheck && !subject.trim() && !isReply) {
      setAsk("subject");
      return;
    }
    setBusy(true);
    try {
      if (!(await waitForUploads())) return;
      let id: string | null = null;
      try {
        id = await saveDraft();
      } catch (e) {
        toast(`Couldn't save the draft: ${(e as Error).message}`, { kind: "error" });
        return;
      }
      if (!id) { toast("Couldn't save the draft.", { kind: "error" }); return; }
      const undo = me.data?.user?.settings.undoSendSeconds ?? 10;
      const r = await api.post<{ ok: boolean; scheduled?: boolean; undoable?: boolean; send_at?: number }>("/api/send", {
        draft_id: id,
        send_at: sendAt ?? undefined,
        undo_seconds: sendAt ? undefined : undo || undefined,
      });
      qc.invalidateQueries({ queryKey: keys.drafts });
      qc.invalidateQueries({ queryKey: keys.counts });
      dirty.current = false;
      if (r.scheduled && r.undoable && r.send_at) {
        const sendAtMs = r.send_at;
        toast("Sending…", {
          duration: undo * 1000,
          action: {
            label: "Undo",
            onClick: async () => {
              try {
                await api.post("/api/send/cancel", { draft_id: id });
                qc.invalidateQueries({ queryKey: keys.drafts });
                const d = await api.get<Draft>(`/api/drafts/${id}`);
                compose.open({ draft: d });
              } catch (e) {
                if (e instanceof ApiError && e.status === 404) toast("Too late, it's already sent", { kind: "error" });
                else toast((e as Error).message, { kind: "error" });
              }
            },
          },
        });
        onClose();
        watchSent(id, sendAtMs);
      } else if (r.scheduled) {
        toast(`Scheduled for ${new Date(sendAt!).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`, { kind: "success" });
        onClose();
      } else if (r.ok) {
        onClose();
        watchSent(id, Date.now());
      }
    } catch (e) {
      push({ title: "Couldn't send.", body: (e as Error).message, kind: "error" });
    } finally {
      setBusy(false);
      setSchedOpen(false);
    }
  };

  const reallyDiscard = async () => {
    dirty.current = false;
    if (draftIdRef.current) await api.del(`/api/drafts/${draftIdRef.current}`).catch(() => {});
    qc.invalidateQueries({ queryKey: keys.drafts });
    onClose();
  };

  /** Closing keeps the draft: save right away; an untouched empty draft or a
   *  seeded reply/forward the user never edited leaves no draft behind. */
  const closeComposer = async () => {
    if (isEmpty() || (!touched.current && !draft)) {
      if (draftIdRef.current) await api.del(`/api/drafts/${draftIdRef.current}`).catch(() => {});
      qc.invalidateQueries({ queryKey: keys.drafts });
      onClose();
      return;
    }
    try {
      const id = await saveDraft();
      if (id) toast("Saved to drafts", { kind: "success" });
    } catch (e) {
      toast(`Couldn't save the draft: ${(e as Error).message}`, { kind: "error" });
    }
    qc.invalidateQueries({ queryKey: keys.drafts });
    onClose();
  };

  const discard = () => {
    if (isEmpty() && !draftIdRef.current) { onClose(); return; }
    setAsk("discard");
  };

  const openLink = () => {
    const s = window.getSelection();
    savedRange.current = s && s.rangeCount ? s.getRangeAt(0).cloneRange() : null;
    setLinkUrl("");
    setLinkOpen(true);
  };
  const insertLink = () => {
    let url = linkUrl.trim();
    if (!url) return;
    if (!/^[a-z]+:/i.test(url)) url = "https://" + url;
    bodyRef.current?.focus();
    const s = window.getSelection();
    if (savedRange.current && s) {
      s.removeAllRanges();
      s.addRange(savedRange.current);
    }
    if (s && s.isCollapsed) document.execCommand("insertHTML", false, `<a href="${url.replace(/"/g, "&quot;")}">${url.replace(/</g, "&lt;")}</a>`);
    else document.execCommand("createLink", false, url);
    markDirty();
    setLinkOpen(false);
  };

  const fromMb = mailboxById(groups, mailboxId);
  const rowLabel = (t: string) => <span className="w-14 shrink-0 text-[13px] text-muted-foreground select-none">{t}</span>;
  const status = savedLabel(save, nowTick);
  const noRecipients = !to.length && !cc.length && !bcc.length;

  return (
    <Sheet open onClose={() => void closeComposer()} width={560} title={title} bare>
      <div
        className="h-full flex flex-col relative"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !busy && !noRecipients) {
            e.preventDefault();
            e.stopPropagation();
            void doSend();
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("Files")) {
            e.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          if (e.dataTransfer.files?.length) {
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }
        }}
      >
        {dragging && (
          <div className="absolute inset-1 z-20 rounded-lg border border-dashed border-ring bg-background/90 flex items-center justify-center text-sm text-muted-foreground pointer-events-none">
            <Paperclip size={14} className="mr-2" /> Drop to attach
          </div>
        )}
        <div className="flex items-center gap-1 px-4 h-12 border-b border-border shrink-0">
          <span className="text-[13px] font-medium flex-1">{title}</span>
          <button className="p-2 rounded-md hover:bg-accent text-muted-foreground" aria-label="Close" onClick={() => void closeComposer()}>
            <X className="size-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 flex flex-col" style={{ borderTop: `2px solid ${edgeColor}` }}>
          {/* From — locked on replies */}
          {isReply || seed.lockMailbox ? (
            <div className="flex items-center gap-3 px-4 h-10 border-b border-border">
              {rowLabel("From")}
              {fromMb && (
                <span className="inline-flex items-center gap-2 min-w-0">
                  <DomainTile name={mailboxDomain(groups, mailboxId)?.name ?? ""} index={domainIdx} size={16} />
                  <span className="font-mono text-[13px] truncate">{fromMb.email}</span>
                </span>
              )}
            </div>
          ) : (
            <Popover
              trigger={({ open }) => (
                <button className={cn("flex items-center gap-2 px-4 h-10 w-full border-b border-border text-left", open && "bg-accent")}>
                  {rowLabel("From")}
                  {fromMb ? (
                    <>
                      <DomainTile name={mailboxDomain(groups, mailboxId)?.name ?? ""} index={domainIdx} size={16} />
                      <span className="font-mono text-[13px] truncate">{fromMb.display_name ? `${fromMb.display_name} ` : ""}&lt;{fromMb.email}&gt;</span>
                    </>
                  ) : (
                    <span className="text-[13px] text-muted-foreground">Choose an address</span>
                  )}
                  <ChevronDown className="size-3.5 text-muted-foreground ml-auto" />
                </button>
              )}
            >
              {(close) => (
                <Menu width={300}>
                  {groups.map((g, gi) => (
                    <div key={g.id || "other"}>
                      <MenuLabel>
                        <span className="inline-flex items-center gap-1.5">
                          <DomainTile name={g.name} index={gi} size={12} /> {g.name || "Other"}
                        </span>
                      </MenuLabel>
                      {g.mailboxes.map((m) => (
                        <MenuItem key={m.id} checked={m.id === mailboxId} onClick={() => { pickMailbox(m.id); close(); }}>
                          <span className="font-mono text-xs">{m.email}</span>
                        </MenuItem>
                      ))}
                    </div>
                  ))}
                </Menu>
              )}
            </Popover>
          )}

          <div>
            <AddressInput
              label="To"
              value={to}
              onChange={(v) => { setTo(v); markDirty(); }}
              autoFocus={!isReply && !to.length}
              placeholder="name@domain.com"
              trailing={
                !showCcBcc ? (
                  <button className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowCcBcc(true)}>Cc/Bcc</button>
                ) : undefined
              }
            />
            {showCcBcc && (
              <>
                <AddressInput label="Cc" value={cc} onChange={(v) => { setCc(v); markDirty(); }} />
                <AddressInput label="Bcc" value={bcc} onChange={(v) => { setBcc(v); markDirty(); }} />
              </>
            )}
            <div className="flex items-center gap-3 px-4 py-1.5 border-b border-border">
              <span className="w-14 shrink-0 text-[13px] text-muted-foreground">Subject</span>
              <input
                className="flex-1 min-w-0 bg-transparent outline-none text-[14px] h-6 placeholder:text-tertiary"
                value={subject}
                onChange={(e) => { setSubject(e.target.value); markDirty(); }}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); bodyRef.current?.focus(); } }}
                placeholder="Subject"
              />
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3">
            <div
              ref={bodyRef}
              contentEditable
              suppressContentEditableWarning
              data-placeholder="Write something…"
              className="outline-none text-[14px] leading-6 min-h-32 empty:before:content-[attr(data-placeholder)] empty:before:text-tertiary [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5"
              onInput={markDirty}
              onPaste={(e) => {
                if (e.clipboardData.files?.length) {
                  e.preventDefault();
                  addFiles(e.clipboardData.files);
                }
              }}
            />
            {quoteHtml && (
              <div className="mt-3">
                <div className="flex items-center gap-3 flex-wrap">
                  <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => setShowQuote((s) => !s)}>
                    <ChevronDown className={cn("transition-transform", showQuote && "rotate-180")} />
                    {showQuote ? "Hide" : "Show"} quoted text
                  </Button>
                  <button className="text-xs text-muted-foreground hover:text-foreground" onClick={() => { setIncludeQuote((v) => !v); markDirty(); }}>
                    {includeQuote ? "Don't include" : "Include when sending"}
                  </button>
                </div>
                {showQuote && <div className="mt-2 border-l-2 border-border pl-3 text-muted-foreground text-[13px] max-h-64 overflow-y-auto [&_img]:max-w-full" dangerouslySetInnerHTML={{ __html: quoteHtml }} />}
              </div>
            )}
            {atts.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-4">
                {atts.map((a) => (
                  <span key={a.id ?? a.filename} className="inline-flex items-center gap-1.5 h-7 rounded-md border border-border px-2 text-xs max-w-64">
                    <Paperclip className="size-3 text-muted-foreground shrink-0" />
                    <span className="truncate">{a.filename}</span>
                    <span className="text-muted-foreground tnum shrink-0">{fmtSize(a.size)}</span>
                    {a.progress !== undefined && <Progress value={a.progress} className="w-10 h-1" />}
                    {a.error && <span className="text-destructive">{a.error}</span>}
                    {a.progress === undefined && (
                      <button aria-label={`Remove ${a.filename}`} className="text-muted-foreground hover:text-foreground" onClick={() => void removeAtt(a)}>
                        <X className="size-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-0.5 px-3 py-2 border-t border-border shrink-0 pb-safe">
            <span className="hidden sm:flex items-center gap-0.5">
              <ToolButton label="Bold" onClick={() => exec("bold")}><Bold /></ToolButton>
              <ToolButton label="Italic" onClick={() => exec("italic")}><Italic /></ToolButton>
              <ToolButton label="Underline" onClick={() => exec("underline")}><Underline /></ToolButton>
              <Popover
                side="top"
                open={linkOpen}
                onOpenChange={setLinkOpen}
                trigger={({ open }) => (
                  <Button variant="ghost" size="icon-sm" aria-label="Link" title="Link" onMouseDown={(e) => e.preventDefault()} onClick={openLink} className={cn("text-muted-foreground hover:text-foreground", open && "bg-accent text-foreground")}>
                    <Link2 />
                  </Button>
                )}
              >
                <form className="flex items-center gap-1.5 p-1.5" onSubmit={(e) => { e.preventDefault(); insertLink(); }}>
                  <Input autoFocus value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} placeholder="https://" className="h-7 text-[13px] w-52" />
                  <Button type="submit" size="sm" disabled={!linkUrl.trim()}><Check /> Add</Button>
                </form>
              </Popover>
              <span className="hidden md:flex items-center gap-0.5">
                <ToolButton label="Bulleted list" onClick={() => exec("insertUnorderedList")}><List /></ToolButton>
                <ToolButton label="Numbered list" onClick={() => exec("insertOrderedList")}><ListOrdered /></ToolButton>
                <ToolButton label="Quote" onClick={() => exec("formatBlock", "blockquote")}><Quote /></ToolButton>
                <ToolButton label="Clear formatting" onClick={() => exec("removeFormat")}><RemoveFormatting /></ToolButton>
              </span>
            </span>
            <ToolButton label="Attach files" onClick={() => fileRef.current?.click()}><Paperclip /></ToolButton>
            <input ref={fileRef} type="file" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
            <span className="flex-1" />
            {status && (
              <span className="text-xs tnum mr-1 hidden sm:inline text-tertiary" aria-live="polite">
                {status}
              </span>
            )}
            <ToolButton label={isEmpty() && !draftId ? "Close" : "Discard draft"} onClick={discard}><Trash2 /></ToolButton>
            <Popover
              side="top"
              align="right"
              open={schedOpen}
              onOpenChange={setSchedOpen}
              trigger={() => (
                <Button variant="ghost" size="icon-sm" aria-label="Schedule send" disabled={busy || noRecipients} className={cn(schedOpen && "bg-accent")}>
                  <CalendarClock />
                </Button>
              )}
            >
              <DateTimePicker title="Send later" verb="Schedule" onPick={(ms) => { setSchedOpen(false); void doSend(ms); }} />
            </Popover>
            <Button size="sm" className="gap-1.5 ml-1" disabled={busy || !mailboxId || noRecipients} onClick={() => void doSend()} title="Send (⌘↵)">
              <Send className="size-4" /> Send
            </Button>
          </div>
        </div>

        <Confirm
          open={ask === "discard"}
          onClose={() => setAsk(null)}
          onConfirm={() => void reallyDiscard()}
          title="Discard this message?"
          body="The draft is deleted and the text is gone."
          confirmLabel="Discard"
        />
        <Confirm
          open={ask === "subject"}
          onClose={() => setAsk(null)}
          onConfirm={() => void doSend(undefined, true)}
          title="Send without a subject?"
          body="The recipient will see “(no subject)”."
          confirmLabel="Send"
        />
      </div>
    </Sheet>
  );
}
