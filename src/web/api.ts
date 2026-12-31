import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type * as T from "@shared/types";

export class ApiError extends Error {
  status: number;
  code: string;
  /** The parsed error body — carries extras like `mx` on mx_in_use. */
  body: T.ApiErrorBody | null;
  constructor(status: number, message: string, code = "", body: T.ApiErrorBody | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function request<R>(method: string, path: string, body?: unknown): Promise<R> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method,
    headers,
    credentials: "include",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    const p = location.pathname;
    if (!p.startsWith("/login") && !p.startsWith("/setup")) {
      location.href = "/login?next=" + encodeURIComponent(p + location.search);
    }
    throw new ApiError(401, "Please log in");
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const body = (data as T.ApiErrorBody | null) ?? null;
    const code = body?.error || res.statusText || "Request failed";
    // Prefer the server's own message: provider errors carry the real reason.
    throw new ApiError(res.status, body?.message?.trim() || humanize(code), code, body);
  }
  return data as R;
}

function humanize(code: string): string {
  const map: Record<string, string> = {
    invalid_credentials: "Wrong email or password.",
    setup_done: "Setup has already been completed. Just log in.",
    unauthorized: "Please log in.",
    forbidden: "You don't have permission to do that.",
    not_found: "Not found.",
    draft_in_flight: "This draft is already being sent.",
    too_many_recipients: "Too many recipients (max 50).",
    send_at_in_past: "That send time is in the past.",
    send_at_too_far: "You can't schedule more than a year ahead.",
    body_too_large: "The message body is too large.",
    attachments_too_large: "Attachments total more than 18 MB.",
    attachment_missing: "An attachment could not be read.",
    schedule_failed: "Scheduling failed — the draft is unchanged.",
    reply_from_other_mailbox: "Replies must go out from the address that received the thread.",
    label_exists: "A label with that name already exists.",
    label_limit: "You can have at most 20 labels.",
    too_many_labels: "You can have at most 20 labels.",
    label_not_found: "Label not found.",
    draft_locked: "This draft is scheduled or sending — cancel it first.",
    draft_scheduled: "This draft is scheduled or sending — cancel it first.",
    draft_not_found: "Draft not found.",
    not_scheduled: "That draft isn't scheduled.",
    invalid_undo_seconds: "Undo send can only be 1–60 seconds.",
    invalid_code: "That code didn't work — check it and try again.",
    already_enabled: "Two-factor is already on.",
    not_enabled: "Two-factor isn't on.",
    setup_first: "Set up two-factor first.",
    mfa_ticket_expired: "That sign-in expired — log in again.",
    mfa_too_many_attempts: "Too many tries — log in again.",
    too_many_attempts: "Too many tries — wait a bit and try again.",
    file_required: "No file was attached.",
    attachment_not_stored: "That file wasn't stored.",
    domain_exists: "That domain is already added.",
    mailbox_exists: "That address already exists.",
    invalid_domain: "That doesn't look like a domain name.",
    invalid_local_part: "That doesn't look like a valid address.",
    invalid_mailbox: "Pick one of your addresses.",
    invalid_folder: "Can't move there.",
    invalid_email: "That doesn't look like an email address.",
    no_mailbox: "Pick an address to send from.",
    no_recipients: "Add at least one recipient.",
    mx_in_use: "That domain already receives mail somewhere else.",
    thread_not_found: "That conversation isn't here anymore.",
    message_not_found: "That message isn't here anymore.",
    name_required: "A name is needed.",
    password_too_short: "Use at least 8 characters.",
    account_disabled: "This account is disabled.",
    endpoint_required: "A push endpoint is needed.",
    invalid_subscription: "That push subscription isn't valid.",
    send_failed: "Couldn't send.",
    sending_not_configured: "No outbound provider for this address.",
    bad_request: "That request wasn't understood.",
    internal_error: "Something went wrong — try again.",
    migration_failed: "Database update failed.",
  };
  return map[code] || code.replace(/_/g, " ");
}

export const api = {
  get: <R>(path: string) => request<R>("GET", path),
  post: <R>(path: string, body?: unknown) => request<R>("POST", path, body ?? {}),
  patch: <R>(path: string, body?: unknown) => request<R>("PATCH", path, body ?? {}),
  del: <R>(path: string, body?: unknown) => request<R>("DELETE", path, body),
};

export function qs(params: Record<string, string | number | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

// ---------- Query keys ----------
export const keys = {
  me: ["me"] as const,
  counts: ["counts"] as const,
  threads: (folder: string, scope = "", label = "", unread = "") => ["threads", folder, scope, label, unread] as const,
  thread: (id: string) => ["thread", id] as const,
  suggest: (q: string) => ["suggest", q] as const,
  labels: ["labels"] as const,
  drafts: ["drafts"] as const,
  draft: (id: string) => ["draft", id] as const,
  search: (q: string) => ["search", q] as const,
};

export function invalidateMail(qc: QueryClient) {
  for (const k of [["threads"], ["thread"], ["counts"], ["search"], ["drafts"], ["me"]]) {
    qc.invalidateQueries({ queryKey: k });
  }
}

/** Every cached list that holds thread rows: folder lists and search pages. */
function* listCaches(qc: QueryClient) {
  for (const prefix of [["threads"], ["search"]] as const) {
    for (const [key, data] of qc.getQueriesData<unknown>({ queryKey: prefix })) yield [key, data] as const;
  }
}

/** Optimistically drop threads from every list page cache. Returns the removed rows for rollback. */
export function removeThreadsFromLists(qc: QueryClient, ids: string[]) {
  const set = new Set(ids);
  const backups: [readonly unknown[], unknown][] = [];
  for (const [key, data] of listCaches(qc)) {
    backups.push([key, data]);
    qc.setQueryData(key, (old: any) => {
      if (!old?.pages) return old;
      return {
        ...old,
        pages: old.pages.map((p: any) => ({
          ...p,
          important: (p.important ?? []).filter((t: T.ThreadSummary) => !set.has(t.id)),
          threads: (p.threads ?? []).filter((t: T.ThreadSummary) => !set.has(t.id)),
        })),
      };
    });
  }
  return backups;
}
export function restoreListBackups(qc: QueryClient, backups: [readonly unknown[], unknown][]) {
  for (const [key, data] of backups) qc.setQueryData(key, data);
}

// ---------- Me / counts ----------
export interface MeResponse {
  user: T.User | null;
  mailboxes: T.Mailbox[];
  domains: { id: string; name: string }[];
  labels: T.Label[];
  setup_required: boolean;
}
export function useMe() {
  return useQuery({ queryKey: keys.me, queryFn: () => api.get<MeResponse>("/api/me"), staleTime: 60_000 });
}
export function useCounts(enabled = true) {
  return useQuery({ queryKey: keys.counts, queryFn: () => api.get<T.Counts>("/api/counts"), refetchInterval: 120_000, enabled });
}

// ---------- Threads ----------
export interface ThreadsPage {
  important: T.ThreadSummary[];
  threads: T.ThreadSummary[];
  next_cursor: string | null;
}
export function useThreads(scope: { folder: string; mailbox?: string; domain?: string; label?: string; unread?: string }) {
  return useInfiniteQuery({
    queryKey: keys.threads(scope.folder, `${scope.mailbox ?? ""}/${scope.domain ?? ""}`, scope.label ?? "", scope.unread ?? ""),
    queryFn: ({ pageParam }) =>
      api.get<ThreadsPage>(`/api/threads${qs({ folder: scope.folder, mailbox: scope.mailbox, domain: scope.domain, label: scope.label, unread: scope.unread, cursor: pageParam })}`),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    refetchInterval: 120_000,
  });
}
export function useThread(id: string | undefined) {
  return useQuery({
    queryKey: keys.thread(id ?? ""),
    // Always peek: opening a conversation marks it read via an explicit `read` action instead.
    queryFn: () => api.get<T.ThreadDetail>(`/api/threads/${id}?peek=1`),
    enabled: !!id,
  });
}
export function useSearch(q: string, scope: { mailbox?: string; domain?: string }) {
  return useInfiniteQuery({
    queryKey: [...keys.search(q), scope.mailbox ?? "", scope.domain ?? ""],
    queryFn: ({ pageParam }) => api.get<T.SearchResult>(`/api/search${qs({ q, mailbox: scope.mailbox, domain: scope.domain, page: pageParam })}`),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: q.trim().length > 0,
  });
}

export type ThreadAction = {
  ids: string[];
  action: "move" | "delete" | "read" | "unread" | "spam" | "not_spam" | "label" | "important";
  folder?: "inbox" | "archive" | "trash";
  label_id?: string | null;
  on?: boolean;
};
/** Optimistically patch rows in every list page cache. Returns backups for rollback. */
export function patchThreadsInLists(qc: QueryClient, ids: string[], patch: Partial<T.ThreadSummary>) {
  const set = new Set(ids);
  const backups: [readonly unknown[], unknown][] = [];
  for (const [key, data] of listCaches(qc)) {
    backups.push([key, data]);
    qc.setQueryData(key, (old: any) => {
      if (!old?.pages) return old;
      return {
        ...old,
        pages: old.pages.map((p: any) => ({
          ...p,
          important: (p.important ?? []).map((t: T.ThreadSummary) => (set.has(t.id) ? { ...t, ...patch } : t)),
          threads: (p.threads ?? []).map((t: T.ThreadSummary) => (set.has(t.id) ? { ...t, ...patch } : t)),
        })),
      };
    });
  }
  return backups;
}

export interface PrevThreadState {
  folder?: string;
  label_id?: string | null;
  unread?: boolean;
  important?: boolean;
}

/** Snapshot each thread's current row state from every cached list (threads + search). */
export function snapshotThreads(qc: QueryClient, ids: string[]): Map<string, PrevThreadState> {
  const out = new Map<string, PrevThreadState>();
  const set = new Set(ids);
  for (const [, data] of listCaches(qc)) {
    for (const p of (data as any)?.pages ?? []) {
      for (const t of [...(p.important ?? []), ...(p.threads ?? [])] as T.ThreadSummary[]) {
        if (set.has(t.id) && !out.has(t.id)) out.set(t.id, { folder: t.folder, label_id: t.label_id, unread: t.unread, important: t.important });
      }
    }
  }
  return out;
}

/** Undo steps that restore each thread's previous state — one request per group. */
export function undoActions(a: ThreadAction, prev: Map<string, PrevThreadState>): ThreadAction[] {
  const byKey = <K>(keyOf: (id: string) => K): Map<K, string[]> => {
    const m = new Map<K, string[]>();
    for (const id of a.ids) {
      const k = keyOf(id);
      const arr = m.get(k);
      if (arr) arr.push(id);
      else m.set(k, [id]);
    }
    return m;
  };
  switch (a.action) {
    case "move": {
      const out: ThreadAction[] = [];
      for (const [f, ids] of byKey((id) => prev.get(id)?.folder ?? "inbox")) {
        if (f === "spam") out.push({ ids, action: "spam" });
        else if (f === "archive" || f === "trash") out.push({ ids, action: "move", folder: f });
        else out.push({ ids, action: "move", folder: "inbox" });
      }
      return out;
    }
    case "spam":
      return [{ ids: a.ids, action: "not_spam" }];
    case "not_spam":
      return [{ ids: a.ids, action: "spam" }];
    case "read":
      return [...byKey((id) => prev.get(id)?.unread !== false).entries()].filter(([v]) => v).map(([, ids]) => ({ ids, action: "unread" as const }));
    case "unread":
      return [...byKey((id) => prev.get(id)?.unread !== true).entries()].filter(([v]) => v).map(([, ids]) => ({ ids, action: "read" as const }));
    case "important":
      return [...byKey((id) => prev.get(id)?.important ?? !a.on).entries()].map(([v, ids]) => ({ ids, action: "important" as const, on: v }));
    case "label":
      return [...byKey((id) => prev.get(id)?.label_id ?? null).entries()].map(([lid, ids]) => ({ ids, action: "label" as const, label_id: lid }));
    default:
      return [];
  }
}

export function useThreadAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: ThreadAction) => api.post<{ ok: boolean; count: number }>("/api/threads/actions", a),
    onMutate: (a) => {
      if (["move", "delete", "spam", "not_spam"].includes(a.action)) return removeThreadsFromLists(qc, a.ids);
      if (a.action === "read" || a.action === "unread") {
        const unread = a.action === "unread" ? 1 : 0;
        // Inbox count moves with read/unread on inbox threads.
        const set = new Set(a.ids);
        let delta = 0;
        for (const [, data] of qc.getQueriesData<{ pages: { threads: T.ThreadSummary[]; important: T.ThreadSummary[] }[] }>({ queryKey: ["threads"] })) {
          for (const p of data?.pages ?? []) {
            for (const t of [...(p.threads ?? []), ...(p.important ?? [])]) {
              if (set.has(t.id) && t.folder === "inbox" && Number(t.unread) !== unread) delta += unread ? 1 : -1;
            }
          }
        }
        const backups = patchThreadsInLists(qc, a.ids, { unread: !!unread });
        if (delta) qc.setQueryData(keys.counts, (old: T.Counts | undefined) => (old ? { ...old, inbox: Math.max(0, old.inbox + delta) } : old));
        return backups;
      }
      if (a.action === "important") return patchThreadsInLists(qc, a.ids, { important: !!a.on });
      if (a.action === "label") return patchThreadsInLists(qc, a.ids, { label_id: a.label_id ?? null });
      return undefined;
    },
    onError: (_e, _a, backups) => {
      if (backups) restoreListBackups(qc, backups);
    },
    onSettled: () => invalidateMail(qc),
  });
}

// ---------- Contacts ----------
export function useSuggest(q: string, enabled = true) {
  return useQuery({
    queryKey: keys.suggest(q),
    queryFn: () => api.get<T.ContactsSuggestResponse>(`/api/contacts/suggest${qs({ q })}`),
    select: (r) => r.contacts,
    enabled,
    staleTime: 60_000,
  });
}

// ---------- Labels ----------
export function useLabels(enabled = true) {
  return useQuery({ queryKey: keys.labels, queryFn: () => api.get<T.Label[]>("/api/labels"), enabled });
}

// ---------- Drafts ----------
export function useDrafts() {
  return useQuery({ queryKey: keys.drafts, queryFn: () => api.get<T.Draft[]>("/api/drafts"), refetchInterval: 60_000 });
}
export function useDraft(id: string | undefined, enabled = true) {
  return useQuery({ queryKey: keys.draft(id ?? ""), queryFn: () => api.get<T.Draft>(`/api/drafts/${id}`), enabled: !!id && enabled, retry: 0 });
}

// ---------- Domains / mailboxes ----------
export function useDomains(enabled = true) {
  return useQuery({ queryKey: ["domains"], queryFn: () => api.get<T.Domain[]>("/api/domains"), enabled });
}

export interface SendBody {
  mailbox_id?: string;
  thread_id?: string;
  reply_to_message_id?: string;
  draft_id?: string;
  to?: T.Address[];
  cc?: T.Address[];
  bcc?: T.Address[];
  subject?: string;
  body_html?: string;
  send_at?: number | null;
  undo_seconds?: number;
}
export interface SendResult {
  ok: boolean;
  scheduled?: boolean;
  undoable?: boolean;
  draft_id?: string;
  send_at?: number;
  thread_id?: string;
}
