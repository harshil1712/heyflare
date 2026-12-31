import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { CalendarDotsIcon, LinkIcon, ListBulletsIcon, ListNumbersIcon, PaperclipIcon, PaperPlaneTiltIcon, QuotesIcon, SparkleIcon, TextBolderIcon, TextItalicIcon, TextUnderlineIcon, TrashIcon, XIcon } from "@phosphor-icons/react";
import { Button, Input, LayerDialog, Loader, Popover, Select, TagInput, Tooltip, cn } from "@cloudflare/kumo";
import type { Address, Draft } from "@shared/types";
import { api, assistantDraft, useMe, useSuggest } from "../api";
import { useCompose } from "../App";
import { formatAddress, parseAddress } from "../lib/address";
import { fmtFull, fmtSize, textToHtml } from "../lib/format";
import { sendDraft } from "../lib/send";
import { toast } from "../lib/toast";
import { Confirm } from "./Confirm";
import { sanitizeEmailHtml } from "./HtmlBody";
import { useFilters } from "./Shell";

export interface ComposeSeed {
  draft?: Draft;
  mailbox_id?: string;
  kind?: "reply" | "forward";
  thread_id?: string;
  reply_to_message_id?: string;
  to?: Address[];
  cc?: Address[];
  subject?: string;
  /** HTML of the message being answered or forwarded, added below the text on save. */
  quote?: string;
  copy_attachments_from?: string;
}

interface FileChip {
  /** Attachment id once stored; a temporary one while uploading. */
  id: string;
  filename: string;
  size: number;
  uploading?: boolean;
  error?: string;
}

const FORMATS: { label: string; icon: ReactNode; command: string; value?: string }[] = [
  { label: "Bold", icon: <TextBolderIcon />, command: "bold" },
  { label: "Italic", icon: <TextItalicIcon />, command: "italic" },
  { label: "Underline", icon: <TextUnderlineIcon />, command: "underline" },
  { label: "Bulleted list", icon: <ListBulletsIcon />, command: "insertUnorderedList" },
  { label: "Numbered list", icon: <ListNumbersIcon />, command: "insertOrderedList" },
  { label: "Quote", icon: <QuotesIcon />, command: "formatBlock", value: "blockquote" },
];

const LAST_FROM = "heyflare.lastFrom";

function sendLaterOptions(): { label: string; at: number }[] {
  const on = (days: number, hour: number) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return d.setHours(hour, 0, 0, 0);
  };
  const now = new Date();
  const tonight = on(0, Math.min(now.getHours() + 3, 21));
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    ...(tonight > Date.now() + 15 * 60_000 ? [{ label: "Later today", at: tonight }] : []),
    { label: "Tomorrow", at: on(1, 9) },
    ...(toMonday > 1 ? [{ label: "Monday", at: on(toMonday, 9) }] : []),
  ];
}

const signatureHtml = (signature: string) => (signature ? `<div data-signature>${textToHtml(signature)}</div>` : "");

function Recipients({ label, value, onChange, inputRef }: { label: string; value: Address[]; onChange: (v: Address[]) => void; inputRef?: RefObject<HTMLInputElement | null> }) {
  const [query, setQuery] = useState("");
  const suggestions = useSuggest(query, !!query);
  return (
    <>
      <TagInput
        ref={inputRef}
        label={label}
        list={`suggest-${label}`}
        value={value.map(formatAddress)}
        onValueChange={(tags) => onChange(tags.flatMap((t) => parseAddress(t) ?? []))}
        validateValue={(t) => !!parseAddress(t)}
        labels={{ invalidValue: (t) => `“${t}” isn't an email address.` }}
        onChange={(e) => setQuery(e.target.value)}
      />
      <datalist id={`suggest-${label}`}>
        {suggestions.data?.map((c) => <option key={c.email} value={formatAddress({ email: c.email, name: c.name.replaceAll(",", "") })} />)}
      </datalist>
    </>
  );
}

export function Composer({ seed, onClose }: { seed: ComposeSeed; onClose: () => void }) {
  const me = useMe();
  const qc = useQueryClient();
  const compose = useCompose();
  const filters = useFilters();
  const { draft } = seed;
  const mailboxes = me.data?.mailboxes ?? [];
  const isReply = seed.kind === "reply" || !!draft?.thread_id;
  const signatureOf = (id?: string) => mailboxes.find((m) => m.id === id)?.signature ?? "";

  const [fields, setFields] = useState(() => ({
    mailboxId:
      draft?.mailbox_id ??
      seed.mailbox_id ??
      filters.mailbox ??
      mailboxes.find((m) => (filters.domain ? m.domain_id === filters.domain : m.id === localStorage.getItem(LAST_FROM)))?.id ??
      mailboxes[0]?.id,
    to: draft?.to ?? seed.to ?? [],
    cc: draft?.cc ?? seed.cc ?? [],
    bcc: draft?.bcc ?? [],
    subject: draft?.subject ?? seed.subject ?? "",
    includeQuote: !!seed.quote,
  }));
  const [files, setFiles] = useState<FileChip[]>(draft?.attachments ?? []);
  const [showCc, setShowCc] = useState(fields.cc.length + fields.bcc.length > 0);
  const [showQuote, setShowQuote] = useState(false);
  const [status, setStatus] = useState("");
  const [open, setOpen] = useState(true);
  const [sending, setSending] = useState(false);
  const [ask, setAsk] = useState<"discard" | "subject" | "brackets" | null>(null);
  const [dragging, setDragging] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [customTime, setCustomTime] = useState("");
  // One object for the composer's lifetime: React would write a new one over what has been typed.
  const [initialBody] = useState(() => ({ __html: draft ? sanitizeEmailHtml(draft.body_html) : `<div><br></div>${signatureHtml(signatureOf(fields.mailboxId))}` }));
  const quote = useMemo(() => (seed.quote ? sanitizeEmailHtml(seed.quote) : ""), [seed.quote]);

  // Saves run outside the render that started them, sometimes after unmount, so they read these.
  const latest = useRef({ fields, files });
  latest.current.files = files;
  const body = useRef<HTMLDivElement>(null!);
  const draftId = useRef(draft?.id);
  const unsaved = useRef(false);
  const touched = useRef(!!draft);
  const autosave = useRef(0);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const uploads = useRef(new Map<string, Promise<boolean>>());
  const root = useRef<HTMLDivElement>(null);
  const toInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const selection = useRef<Range | null>(null);
  // Assistant row: its prompt, and what the last draft used / still needs.
  const [aiRequest, setAiRequest] = useState("");
  const [aiRunning, setAiRunning] = useState(false);
  const [aiNote, setAiNote] = useState<{ sources: string[] | null; brackets: boolean } | null>(null);
  const [hasText, setHasText] = useState(false);
  const [bracketsLeft, setBracketsLeft] = useState<string[]>([]);
  const pendingSend = useRef<number | undefined>(undefined);
  const closed = useRef(false);

  /** The composer's own markup — signature excluded — for emptiness and the assistant. */
  const ownHtml = () => {
    const el = body.current?.cloneNode(true) as HTMLElement | undefined;
    el?.querySelector("[data-signature]")?.remove();
    return el;
  };
  /** Own text with line breaks kept (textContent alone drops them). */
  const bodyText = () => {
    const el = ownHtml();
    if (!el) return "";
    el.querySelectorAll("br").forEach((b) => b.replaceWith("\n"));
    el.querySelectorAll("div,p,li,blockquote").forEach((b) => b.append("\n"));
    return (el.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
  };
  const isEmpty = () => {
    const f = latest.current.fields;
    return !ownHtml()?.textContent?.trim() && !f.subject.trim() && !f.to.length && !f.cc.length && !f.bcc.length && !latest.current.files.length;
  };

  /** Write the current state to the draft. One save at a time, so an older one can't land last. */
  const save = (): Promise<string> => {
    const job = saves.current.then(async () => {
      const f = latest.current.fields;
      const quoted = !f.includeQuote ? "" : seed.kind === "forward" ? `<div class="hey-forward">${quote}</div>` : `<div class="hey-quote"><blockquote>${quote}</blockquote></div>`;
      const content = { mailbox_id: f.mailboxId, to: f.to, cc: f.cc, bcc: f.bcc, subject: f.subject, body_html: body.current.innerHTML + quoted };
      unsaved.current = false;
      setStatus("Saving…");
      try {
        if (draftId.current) await api.patch(`/api/drafts/${draftId.current}`, content);
        else {
          const created = await api.post<Draft>("/api/drafts", { ...content, thread_id: seed.thread_id, reply_to_message_id: seed.reply_to_message_id, copy_attachments_from: seed.copy_attachments_from });
          draftId.current = created.id;
          setFiles((all) => [...created.attachments, ...all]);
        }
        setStatus("Saved");
        return draftId.current!;
      } catch (e) {
        unsaved.current = true;
        setStatus("Couldn't save");
        throw e;
      }
    });
    saves.current = job.catch(() => {});
    return job;
  };

  const edited = () => {
    unsaved.current = touched.current = true;
    setHasText(!!bodyText());
    clearTimeout(autosave.current);
    autosave.current = window.setTimeout(() => !isEmpty() && save().catch(toast.error), 1500);
  };
  const edit = (patch: Partial<typeof fields>) => {
    latest.current.fields = { ...latest.current.fields, ...patch };
    setFields(latest.current.fields);
    edited();
  };

  useEffect(() => {
    closed.current = false; // StrictMode mounts twice in dev
    setHasText(!!bodyText());
    // Saving a forward right away copies the original's files, so they show up here.
    if (seed.copy_attachments_from) save().catch(toast.error);
    return () => {
      closed.current = true;
      clearTimeout(autosave.current);
      if (unsaved.current && !isEmpty()) save().catch(toast.error);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Nothing left to save: close, and let the lists catch up. */
  const finish = () => {
    unsaved.current = false;
    setOpen(false);
    qc.invalidateQueries({ queryKey: ["drafts"] });
    qc.invalidateQueries({ queryKey: ["counts"] });
  };
  const discard = async () => {
    clearTimeout(autosave.current);
    await saves.current;
    if (draftId.current) await api.del(`/api/drafts/${draftId.current}`).catch(toast.error);
    finish();
  };
  /** Closing keeps the draft, unless there is nothing in it worth keeping. */
  const close = async () => {
    if (!touched.current || isEmpty()) return discard();
    try {
      await Promise.all(uploads.current.values());
      if (unsaved.current) {
        await save();
        toast.success("Saved to drafts");
      }
      finish();
    } catch (e) {
      toast.error(e);
    }
  };

  const pickFrom = (id: string) => {
    localStorage.setItem(LAST_FROM, id);
    body.current.querySelector("[data-signature]")?.remove();
    body.current.insertAdjacentHTML("beforeend", signatureHtml(signatureOf(id)));
    edit({ mailboxId: id });
  };

  const upload = async (file: File, tempId: string): Promise<boolean> => {
    let result: Partial<FileChip>;
    try {
      const form = new FormData();
      form.append("file", file);
      result = await api.post<FileChip>(`/api/drafts/${draftId.current ?? (await save())}/attachments`, form);
    } catch (e) {
      result = { error: (e as Error).message };
    }
    setFiles((all) => all.map((f) => (f.id === tempId ? { ...f, ...result, uploading: false } : f)));
    return !result.error;
  };
  const addFiles = (list: FileList) => {
    touched.current = true;
    for (const file of list) {
      const id = crypto.randomUUID();
      setFiles((all) => [...all, { id, filename: file.name, size: file.size, uploading: true }]);
      uploads.current.set(id, upload(file, id));
    }
  };
  const removeFile = (file: FileChip) => {
    touched.current = true;
    setFiles((all) => all.filter((f) => f !== file));
    if (!file.error) api.del(`/api/drafts/${draftId.current}/attachments/${file.id}`).catch(toast.error);
  };

  const format = (command: string, value?: string) => {
    body.current.focus();
    document.execCommand(command, false, value);
    edited();
  };
  const addLink = (typed: string) => {
    const url = /^[a-z]+:/i.test(typed) ? typed : `https://${typed}`;
    setLinkOpen(false);
    body.current.focus();
    const s = window.getSelection()!;
    if (selection.current) {
      s.removeAllRanges();
      s.addRange(selection.current);
    }
    if (s.isCollapsed) format("insertHTML", `<a href="${encodeURI(url)}">${textToHtml(typed)}</a>`);
    else format("createLink", url);
  };

  const assist = async () => {
    const current = bodyText();
    if (aiRunning || (!aiRequest.trim() && !current && !isReply)) return;
    setAiRunning(true);
    try {
      const r = await assistantDraft({
        mailbox_id: latest.current.fields.mailboxId,
        thread_id: draft?.thread_id ?? seed.thread_id,
        request: aiRequest.trim(),
        current,
      });
      if (closed.current) return;
      // The box isn't editable while running — flip it back before inserting.
      flushSync(() => setAiRunning(false));
      // Replace everything before the signature so native undo brings the old text back.
      const sig = body.current.querySelector("[data-signature]");
      const range = document.createRange();
      range.selectNodeContents(body.current);
      if (sig) range.setEndBefore(sig);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      body.current.focus();
      // The empty line before the signature comes from the trailing break.
      document.execCommand("insertHTML", false, `${textToHtml(r.text)}${sig ? "<br><br>" : ""}`);
      setAiRequest("");
      setAiNote({ sources: r.sources.length ? r.sources : null, brackets: /\[[^\[\]\n]{2,80}\]/.test(r.text) });
      edited();
    } catch (e) {
      if (!closed.current) toast.error(e);
    } finally {
      if (!closed.current) setAiRunning(false);
    }
  };

  const send = async (sendAt?: number, withoutSubject = false, bracketsOk = false) => {
    // A shortcut or menu can fire while an address is still being typed; leaving the field commits it.
    flushSync(() => (document.activeElement as HTMLElement | null)?.blur());
    const f = latest.current.fields;
    if ([...root.current!.querySelectorAll<HTMLInputElement>("input[list]")].some((i) => i.value.trim())) return void toast.error("One of the addresses isn't complete.");
    if (!f.to.length && !f.cc.length && !f.bcc.length) return void toast.error("Add at least one recipient.");
    if (!f.subject.trim() && !isReply && !withoutSubject && !sendAt) return setAsk("subject");
    // An assistant draft may still carry its [brackets]; ask before they go out the door.
    if (!bracketsOk) {
      const left = bodyText().match(/\[[^\[\]\n]{2,80}\]/g) ?? [];
      if (left.length) {
        pendingSend.current = sendAt;
        setBracketsLeft(left);
        return setAsk("brackets");
      }
    }
    setSending(true);
    try {
      await Promise.all(uploads.current.values());
      if (latest.current.files.some((x) => x.error)) throw new Error("A file didn't upload. Remove it or add it again.");
      const id = await save();
      clearTimeout(autosave.current);
      await sendDraft(qc, id, { sendAt, undoSeconds: me.data?.user?.settings.undoSendSeconds ?? 10, reopen: (d) => compose.open({ draft: d }), onQueued: finish });
    } catch (e) {
      toast.error(e);
    } finally {
      setSending(false);
    }
  };

  const title = draft ? "Edit draft" : seed.kind === "reply" ? "Reply" : seed.kind === "forward" ? "Forward" : "New message";
  const later = customTime ? new Date(customTime).getTime() : 0;

  return (
    <LayerDialog.Root open={open} onOpenChange={(o) => !o && void close()} onOpenChangeComplete={(o) => !o && onClose()} dismissDisabled={sending}>
      <LayerDialog.Content size="lg" initialFocus={() => (fields.to.length ? body.current : toInput.current)}>
        <LayerDialog.Title>{title}</LayerDialog.Title>
        <LayerDialog.Body>
          <div
            ref={root}
            className="flex flex-col gap-3"
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || sending || aiRunning) return;
              e.preventDefault();
              void send();
            }}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes("Files")) return;
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              setDragging(false);
              if (!e.dataTransfer.files.length) return;
              e.preventDefault();
              addFiles(e.dataTransfer.files);
            }}
          >
            {/* A reply has to come from the address that got the message. */}
            <Select label="From" disabled={isReply} value={fields.mailboxId} onValueChange={(id) => id && pickFrom(id)} items={Object.fromEntries(mailboxes.map((m) => [m.id, m.email]))} />
            <div className="relative">
              <Recipients label="To" value={fields.to} onChange={(to) => edit({ to })} inputRef={toInput} />
              {!showCc && <Button variant="ghost" size="xs" className="absolute top-0 right-0" onClick={() => setShowCc(true)}>Cc/Bcc</Button>}
            </div>
            {showCc && (
              <>
                <Recipients label="Cc" value={fields.cc} onChange={(cc) => edit({ cc })} />
                <Recipients label="Bcc" value={fields.bcc} onChange={(bcc) => edit({ bcc })} />
              </>
            )}
            <Input label="Subject" value={fields.subject} onChange={(e) => edit({ subject: e.target.value })} />

            <div className={cn("rounded-lg ring ring-kumo-line focus-within:ring-kumo-focus", dragging && "ring-2 ring-kumo-brand")}>
              <div
                ref={(el) => { if (el) body.current = el; }}
                contentEditable={!aiRunning}
                suppressContentEditableWarning
                role="textbox"
                aria-multiline
                aria-label="Message"
                className="max-h-[45dvh] min-h-48 overflow-y-auto p-3 text-base outline-none [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-kumo-line [&_blockquote]:pl-3 [&_blockquote]:text-kumo-subtle [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5"
                dangerouslySetInnerHTML={initialBody}
                onInput={edited}
                onPaste={(e) => {
                  if (!e.clipboardData.files.length) return;
                  e.preventDefault();
                  addFiles(e.clipboardData.files);
                }}
              />
              {quote && (
                <div className="border-t border-kumo-hairline px-2 py-1">
                  <div className="flex">
                    <Button variant="ghost" size="sm" onClick={() => setShowQuote(!showQuote)}>{showQuote ? "Hide" : "Show"} original</Button>
                    <Button variant="ghost" size="sm" onClick={() => edit({ includeQuote: !fields.includeQuote })}>{fields.includeQuote ? "Leave it out" : "Include it"}</Button>
                  </div>
                  {showQuote && <div className={cn("max-h-48 overflow-y-auto p-2 text-sm text-kumo-subtle [&_img]:max-w-full", !fields.includeQuote && "line-through")} dangerouslySetInnerHTML={{ __html: quote }} />}
                </div>
              )}
            </div>

            <div>
              <div className="flex gap-2">
                <Input
                  className="min-w-0 flex-1"
                  aria-label="Tell the assistant what to write"
                  placeholder={isReply && !hasText ? "Draft a reply, or say what to write" : "Tell the assistant what to write"}
                  value={aiRequest}
                  onChange={(e) => setAiRequest(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
                      e.preventDefault();
                      void assist();
                    }
                  }}
                  disabled={aiRunning}
                />
                <Button
                  variant="outline"
                  icon={<SparkleIcon />}
                  loading={aiRunning}
                  disabled={!aiRequest.trim() && !hasText && !isReply}
                  onClick={() => void assist()}
                >
                  {hasText ? "Rewrite" : "Draft"}
                </Button>
              </div>
              {aiNote && (
                <p className="mt-1 text-xs text-kumo-subtle" aria-live="polite">
                  {aiNote.sources ? `Looked at ${aiNote.sources.join(", ")}.` : ""}
                  {aiNote.sources && aiNote.brackets ? " " : ""}
                  {aiNote.brackets ? "Fill in the parts in [brackets] before you send." : ""}
                </p>
              )}
            </div>

            {files.length > 0 && (
              <ul className="flex flex-wrap gap-1.5">
                {files.map((f) => (
                  <li key={f.id} className="flex h-8 max-w-full items-center gap-1.5 rounded-md bg-kumo-recessed pr-1 pl-2 text-sm">
                    {f.uploading ? <Loader size={14} /> : <PaperclipIcon className="shrink-0" />}
                    <span className="truncate">{f.filename}</span>
                    <span className={cn("shrink-0", f.error ? "text-kumo-danger" : "text-kumo-subtle")}>{f.error ?? fmtSize(f.size)}</span>
                    <Button variant="ghost" size="xs" shape="square" aria-label={`Remove ${f.filename}`} icon={<XIcon />} disabled={f.uploading} onClick={() => removeFile(f)} />
                  </li>
                ))}
              </ul>
            )}

            <div className="flex items-center gap-0.5">
              <div className="hidden items-center gap-0.5 sm:flex">
                {FORMATS.map((f) => (
                  // Keep the text selected while the button is pressed.
                  <Tooltip key={f.label} content={f.label} render={<Button variant="ghost" size="sm" shape="square" aria-label={f.label} icon={f.icon} onMouseDown={(e) => e.preventDefault()} onClick={() => format(f.command, f.value)} />} />
                ))}
                <Popover
                  open={linkOpen}
                  onOpenChange={(o) => {
                    const s = window.getSelection();
                    if (o) selection.current = s?.rangeCount && body.current.contains(s.anchorNode) ? s.getRangeAt(0).cloneRange() : null;
                    setLinkOpen(o);
                  }}
                >
                  <Popover.Trigger render={<Button variant="ghost" size="sm" shape="square" aria-label="Link" icon={<LinkIcon />} onMouseDown={(e) => e.preventDefault()} />} />
                  <Popover.Content>
                    <form
                      className="flex gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        addLink(String(new FormData(e.currentTarget).get("url")).trim());
                      }}
                    >
                      <Input name="url" aria-label="Link address" placeholder="example.com" required autoFocus />
                      <Button type="submit">Add</Button>
                    </form>
                  </Popover.Content>
                </Popover>
              </div>
              <Tooltip content="Attach files" render={<Button variant="ghost" size="sm" shape="square" aria-label="Attach files" icon={<PaperclipIcon />} onClick={() => fileInput.current?.click()} />} />
              <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
              <span className="ml-auto pr-1 text-sm text-kumo-subtle" aria-live="polite">{status}</span>
              <Tooltip content="Discard" render={<Button variant="ghost" size="sm" shape="square" aria-label="Discard" icon={<TrashIcon />} onClick={() => (isEmpty() ? void discard() : setAsk("discard"))} />} />
              <Popover>
                <Popover.Trigger render={<Button variant="ghost" size="sm" shape="square" aria-label="Send later" icon={<CalendarDotsIcon />} disabled={sending || aiRunning} />} />
                <Popover.Content align="end">
                  <Popover.Title>Send later</Popover.Title>
                  <div className="mt-2 flex w-64 flex-col gap-1">
                    {sendLaterOptions().map((o) => (
                      <Button key={o.label} variant="ghost" className="justify-between" onClick={() => void send(o.at)}>
                        {o.label}<span className="font-normal text-kumo-subtle">{fmtFull(o.at)}</span>
                      </Button>
                    ))}
                    <Input type="datetime-local" label="Another time" value={customTime} onChange={(e) => setCustomTime(e.target.value)} />
                    <Button variant="primary" disabled={!(later > Date.now())} onClick={() => void send(later)}>Schedule</Button>
                  </div>
                </Popover.Content>
              </Popover>
              <Button variant="primary" icon={<PaperPlaneTiltIcon />} loading={sending} disabled={aiRunning} title="⌘ Enter" onClick={() => void send()}>Send</Button>
            </div>
          </div>
        </LayerDialog.Body>
      </LayerDialog.Content>

      <Confirm open={ask === "discard"} onClose={() => setAsk(null)} onConfirm={() => void discard()} title="Discard this message?" action="Discard">
        The draft and its files are deleted.
      </Confirm>
      <Confirm open={ask === "subject"} onClose={() => setAsk(null)} onConfirm={() => void send(undefined, true)} title="Send without a subject?" action="Send" destructive={false}>
        The recipient will see an empty subject line.
      </Confirm>
      <Confirm open={ask === "brackets"} onClose={() => setAsk(null)} onConfirm={() => void send(pendingSend.current, true, true)} title="Send with unfilled parts?" action="Send" destructive={false}>
        These parts still need filling in: {bracketsLeft.join(", ")}
      </Confirm>
    </LayerDialog.Root>
  );
}
