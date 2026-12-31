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
  const json = body !== undefined && !(body instanceof FormData);
  const res = await fetch(path, {
    method,
    headers: json ? { "Content-Type": "application/json" } : undefined,
    body: json ? JSON.stringify(body) : (body as FormData | undefined),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  const errBody = (data as T.ApiErrorBody | null) ?? null;
  // Only a session expiry bounces to /login — other 401s (wrong password, bad
  // 2FA code, wrong current password) are ordinary errors shown where they happened.
  if (res.status === 401 && errBody?.error === "unauthorized") {
    const p = location.pathname;
    if (!p.startsWith("/login") && !p.startsWith("/setup")) {
      location.href = "/login?next=" + encodeURIComponent(p + location.search);
    }
    throw new ApiError(401, errBody?.message?.trim() || "Please log in", "unauthorized", errBody);
  }
  if (!res.ok) {
    const code = errBody?.error || res.statusText || "Request failed";
    // Prefer the server's own message: provider errors carry the real reason.
    throw new ApiError(res.status, errBody?.message?.trim() || humanize(code), code, errBody);
  }
  return data as R;
}

// Codes the Worker can actually emit — everything else falls back to a readable form.
function humanize(code: string): string {
  const map: Record<string, string> = {
    invalid_credentials: "Wrong email or password.",
    setup_done: "Setup has already been completed. Just log in.",
    unauthorized: "Please log in.",
    not_found: "Not found.",
    draft_in_flight: "This draft is already being sent.",
    too_many_recipients: "Too many recipients (max 50).",
    send_at_in_past: "That send time is in the past.",
    send_at_too_far: "You can't schedule more than a year ahead.",
    body_too_large: "The message body is too large.",
    attachments_too_large: "Attachments total more than 18 MB.",
    schedule_failed: "Scheduling failed — the draft is unchanged.",
    reply_from_other_mailbox: "Replies must go out from the address that received the thread.",
    label_exists: "A label with that name already exists.",
    too_many_labels: "You can have at most 20 labels.",
    label_not_found: "Label not found.",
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
    no_recipients: "Add at least one recipient.",
    mx_in_use: "That domain already receives mail somewhere else.",
    message_not_found: "That message isn't here anymore.",
    name_required: "A name is needed.",
    password_too_short: "Use at least 8 characters.",
    endpoint_required: "A push endpoint is needed.",
    invalid_subscription: "That push subscription isn't valid.",
    send_failed: "Couldn't send.",
    unknown_action: "That action isn't understood.",
    bad_request: "That request wasn't understood.",
    internal_error: "Something went wrong — try again.",
    migration_failed: "Database update failed.",
    file_too_large: "Files can be at most 4 MB.",
    unsupported_file: "That file type can't be indexed.",
    assistant_failed: "The assistant couldn't write a draft — try again.",
  };
  return map[code] || code.replace(/_/g, " ");
}

export const api = {
  get: <R>(path: string) => request<R>("GET", path),
  post: <R>(path: string, body?: unknown) => request<R>("POST", path, body ?? {}),
  patch: <R>(path: string, body?: unknown) => request<R>("PATCH", path, body ?? {}),
  del: <R>(path: string, body?: unknown) => request<R>("DELETE", path, body),
};

function qs(params: Record<string, string | number | undefined | null>): string {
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
  drafts: ["drafts"] as const,
  search: (q: string) => ["search", q] as const,
  connections: ["connections"] as const,
  knowledge: (domainId: string) => ["knowledge", domainId] as const,
};

export function invalidateMail(qc: QueryClient) {
  for (const k of [["threads"], ["thread"], ["counts"], ["search"], ["drafts"], ["me"]]) {
    qc.invalidateQueries({ queryKey: k });
  }
}

interface Page {
  important?: T.ThreadSummary[];
  threads?: T.ThreadSummary[];
}
interface InfiniteData {
  pages: Page[];
}

/** Every cached list that holds thread rows: folder lists and search pages. */
function* listCaches(qc: QueryClient) {
  for (const prefix of [["threads"], ["search"]] as const) {
    for (const [key, data] of qc.getQueriesData<unknown>({ queryKey: prefix })) yield [key, data] as const;
  }
}

export type ThreadAction = {
  ids: string[];
  action: "move" | "delete" | "read" | "unread" | "spam" | "not_spam" | "label" | "important";
  folder?: "inbox" | "archive" | "trash" | "spam";
  label_id?: string | null;
  on?: boolean;
};

interface PrevThreadState {
  folder?: string;
  label_id?: string | null;
  unread?: boolean;
  important?: boolean;
}

/** Snapshot each thread's current state from every cached list, then the open-thread cache. */
export function snapshotThreads(qc: QueryClient, ids: string[]): Map<string, PrevThreadState> {
  const out = new Map<string, PrevThreadState>();
  const set = new Set(ids);
  for (const [, data] of listCaches(qc)) {
    for (const p of (data as InfiniteData)?.pages ?? []) {
      for (const t of [...(p.important ?? []), ...(p.threads ?? [])]) {
        if (set.has(t.id) && !out.has(t.id)) out.set(t.id, { folder: t.folder, label_id: t.label_id, unread: t.unread, important: t.important });
      }
    }
  }
  // Opened straight from a notification or link, a thread lives only in its own cache.
  for (const id of ids) {
    if (!out.has(id)) {
      const d = qc.getQueryData<T.ThreadDetail>(keys.thread(id));
      if (d) out.set(id, { folder: d.folder, label_id: d.label_id, unread: d.unread, important: d.important });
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
        out.push({ ids, action: "move", folder: f === "archive" || f === "trash" || f === "spam" ? f : "inbox" });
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

/** The fields an action changes on a thread. */
function changes(a: ThreadAction): Partial<T.ThreadSummary> {
  switch (a.action) {
    case "move":
      return { folder: a.folder };
    case "spam":
      return { folder: "spam" };
    case "not_spam":
      return { folder: "inbox" };
    case "read":
    case "unread":
      return { unread: a.action === "unread" };
    case "label":
      return { label_id: a.label_id ?? null };
    case "important":
      return { important: !!a.on };
    case "delete":
      return {};
  }
}

/** Whether a changed row still belongs in the cached list with this query key. */
function stays(key: readonly unknown[], t: T.ThreadSummary): boolean {
  if (key[0] === "search") return t.folder !== "trash" && t.folder !== "spam";
  const [, folder, , label, unread] = key as ReturnType<typeof keys.threads>;
  const inFolder = folder === "sent" ? t.folder !== "trash" : t.folder === folder;
  return inFolder && (!label || t.label_id === label) && (!unread || t.unread);
}

/** Optimistically apply an action to every list page cache. Returns backups for rollback. */
function applyToLists(qc: QueryClient, a: ThreadAction) {
  const patch = changes(a);
  const set = new Set(a.ids);
  const remove = a.action === "delete";
  const backups: [readonly unknown[], unknown][] = [];
  for (const [key, data] of listCaches(qc)) {
    backups.push([key, data]);
    qc.setQueryData(key, (old: InfiniteData | undefined) => {
      if (!old?.pages) return old;
      const mapRow = (t: T.ThreadSummary): T.ThreadSummary | null => {
        if (!set.has(t.id)) return t;
        const next = { ...t, ...patch };
        return !remove && stays(key, next) ? next : null;
      };
      return {
        ...old,
        pages: old.pages.map((p) => ({
          ...p,
          important: (p.important ?? []).map(mapRow).filter((t): t is T.ThreadSummary => !!t),
          threads: (p.threads ?? []).map(mapRow).filter((t): t is T.ThreadSummary => !!t),
        })),
      };
    });
  }
  return backups;
}
function restoreListBackups(qc: QueryClient, backups: [readonly unknown[], unknown][]) {
  for (const [key, data] of backups) qc.setQueryData(key, data);
}

export function useThreadAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: ThreadAction) => api.post<{ ok: boolean; count: number }>("/api/threads/actions", a),
    onMutate: (a) => applyToLists(qc, a),
    onError: (_e, _a, backups) => {
      if (backups) restoreListBackups(qc, backups);
    },
    onSettled: () => invalidateMail(qc),
  });
}

// ---------- Me / counts ----------
interface MeResponse {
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
interface ThreadsPage {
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
    queryFn: () => api.get<T.ThreadDetail>(`/api/threads/${id}`),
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

// ---------- Drafts ----------
export function useDrafts() {
  return useQuery({ queryKey: keys.drafts, queryFn: () => api.get<T.Draft[]>("/api/drafts"), refetchInterval: 60_000 });
}

// ---------- Domains / mailboxes ----------
export function useDomains(enabled = true) {
  return useQuery({ queryKey: ["domains"], queryFn: () => api.get<T.Domain[]>("/api/domains"), enabled });
}

// ---------- Assistant / connected apps ----------
export interface KnowledgeItem {
  id: string;
  name: string;
  size: number;
  status: "indexing" | "ready" | "failed";
}
export function useKnowledge(domainId: string) {
  return useQuery({
    queryKey: keys.knowledge(domainId),
    queryFn: () => api.get<KnowledgeItem[]>(`/api/domains/${domainId}/knowledge`),
    // Poll only while the indexer is still working.
    refetchInterval: (q) => (q.state.data?.some((f) => f.status === "indexing") ? 5_000 : false),
  });
}
export interface Connection {
  id: string;
  name: string;
  scopes: string[];
  created_at: number;
}
export function useConnections() {
  return useQuery({ queryKey: keys.connections, queryFn: () => api.get<Connection[]>("/api/connections") });
}
export function assistantDraft(body: { mailbox_id: string; thread_id?: string; request?: string; current?: string }) {
  return api.post<{ text: string; sources: string[] }>("/api/assistant/draft", body);
}
