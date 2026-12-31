import { useEffect, useMemo, useState } from "react";
import { NavLink, Route, Routes, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Archive, ChevronDown, FileEdit, Globe, Inbox, Mail, Menu as MenuIcon, PenSquare, Search, Send, Settings, Tag, Trash2, TriangleAlert } from "lucide-react";
import { useCounts, useMe } from "../api";
import { cn } from "@/lib/utils";
import { groupMailboxes, type DomainGroup } from "../lib/domains";
import { DomainTile } from "./DomainTile";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useCompose } from "../App";
import FolderPage from "../pages/FolderPage";
import ThreadPage from "../pages/ThreadPage";
import SearchPage from "../pages/SearchPage";
import DraftsPage from "../pages/DraftsPage";
import ScheduledPage from "../pages/ScheduledPage";
import SettingsPage from "../pages/SettingsPage";
import NotFound from "../pages/NotFound";
import { useKeys } from "../lib/keys";
import { Modal } from "./Modal";
import { Kbd } from "@/components/ui/kbd";

export const FOLDER_LINKS = [
  { path: "/", folder: "inbox", label: "Inbox", icon: Inbox },
  { path: "/drafts", folder: "drafts", label: "Drafts", icon: FileEdit },
  { path: "/scheduled", folder: "scheduled", label: "Scheduled", icon: Send },
  { path: "/sent", folder: "sent", label: "Sent", icon: Mail },
  { path: "/archive", folder: "archive", label: "Archive", icon: Archive },
  { path: "/spam", folder: "spam", label: "Spam", icon: TriangleAlert },
  { path: "/trash", folder: "trash", label: "Trash", icon: Trash2 },
] as const;

export function useGroups(): DomainGroup[] {
  const me = useMe();
  return useMemo(() => groupMailboxes(me.data?.domains ?? [], me.data?.mailboxes ?? []), [me.data]);
}

/** Current filters from the URL — they persist across folder navigation. */
export function useFilters() {
  const [sp, setSp] = useSearchParams();
  const f = {
    domain: sp.get("domain") ?? undefined,
    mailbox: sp.get("mailbox") ?? undefined,
    label: sp.get("label") ?? undefined,
    unread: sp.get("unread") ?? undefined,
  };
  const patch = (next: Partial<Record<"domain" | "mailbox" | "label" | "unread", string | undefined>>) => {
    const p = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(next)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    setSp(p);
  };
  return { ...f, patch, hasScope: !!(f.domain || f.mailbox) };
}

function CountBadge({ n }: { n: number }) {
  if (!n) return null;
  return <span className="ml-auto text-xs tnum text-muted-foreground">{n}</span>;
}

function SidebarContent({ groups, onNavigate }: { groups: DomainGroup[]; onNavigate?: () => void }) {
  const counts = useCounts();
  const me = useMe();
  const filters = useFilters();
  const compose = useCompose();
  const [openDomain, setOpenDomain] = useState<string | null>(null);
  const c = counts.data;

  const goFilter = (patch: { domain?: string; mailbox?: string }) => {
    filters.patch(patch);
    onNavigate?.();
  };

  const keepParams = () => {
    const p = new URLSearchParams();
    for (const k of ["domain", "mailbox", "label", "unread"] as const) {
      const v = filters[k];
      if (v) p.set(k, v);
    }
    const s = p.toString();
    return s ? `?${s}` : "";
  };

  const countsFor = (g: DomainGroup) => g.mailboxes.reduce((n, m) => n + (c?.by_mailbox[m.id] ?? 0), 0);

  return (
    <div className="flex h-full flex-col bg-sidebar">
      <div className="px-4 pt-4 pb-3">
        <div className="text-sm font-semibold mb-3">heyflare</div>
        <Button className="w-full gap-2" onClick={() => { onNavigate?.(); compose.open({ mailbox_id: filters.mailbox }); }}>
          <PenSquare className="size-4" /> Compose
        </Button>
      </div>
      <nav className="flex-1 overflow-y-auto px-2 pb-4 space-y-4">
        <div className="space-y-0.5">
          <NavLink
            to={{ pathname: "/search", search: keepParams() }}
            onClick={onNavigate}
            className={({ isActive }) =>
              cn("flex items-center gap-2.5 h-8 px-2 rounded-md text-[13px] hover:bg-sidebar-accent", isActive && "bg-sidebar-accent font-medium")
            }
          >
            <Search className="size-4 text-muted-foreground" />
            <span className="flex-1 truncate">Search</span>
          </NavLink>
          {FOLDER_LINKS.map(({ path, folder, label, icon: Icon }) => (
            <NavLink
              key={path}
              to={{ pathname: path, search: keepParams() }}
              onClick={onNavigate}
              className={({ isActive }) =>
                cn("flex items-center gap-2.5 h-8 px-2 rounded-md text-[13px] hover:bg-sidebar-accent", isActive && "bg-sidebar-accent font-medium")
              }
            >
              <Icon className="size-4 text-muted-foreground" />
              <span className="flex-1 truncate">{label}</span>
              {folder === "inbox" && <CountBadge n={c?.inbox ?? 0} />}
              {folder === "spam" && <CountBadge n={c?.spam ?? 0} />}
              {folder === "drafts" && <CountBadge n={c?.drafts ?? 0} />}
              {folder === "scheduled" && <CountBadge n={c?.scheduled ?? 0} />}
            </NavLink>
          ))}
        </div>

        {groups.length > 0 && (
          <div>
            <div className="px-2 pb-1 text-xs text-muted-foreground">Domains</div>
            <button
              className="flex w-full items-center gap-2.5 h-8 px-2 rounded-md text-[13px] hover:bg-sidebar-accent"
              onClick={() => goFilter({ domain: undefined, mailbox: undefined })}
            >
              <Globe className="size-4 text-muted-foreground" />
              <span className="flex-1 text-left truncate">All domains</span>
            </button>
            {groups.map((g) => {
              const many = g.mailboxes.length > 1;
              const open = openDomain === g.id || filters.domain === g.id;
              return (
                <div key={g.id || "other"}>
                  <div className={cn("flex w-full items-center gap-1 h-8 px-2 rounded-md text-[13px] hover:bg-sidebar-accent", filters.domain === g.id && "bg-sidebar-accent font-medium")}>
                    <button
                      className="flex items-center gap-2.5 flex-1 min-w-0"
                      onClick={() => {
                        if (many) setOpenDomain(open ? null : g.id);
                        goFilter({ domain: g.id || undefined, mailbox: undefined });
                      }}
                    >
                      <DomainTile name={g.name} index={groups.indexOf(g)} />
                      <span className="flex-1 text-left truncate">{g.name || "Other"}</span>
                      <CountBadge n={countsFor(g)} />
                    </button>
                    {many && (
                      <button
                        aria-label={`${open ? "Collapse" : "Expand"} ${g.name}`}
                        className="p-1 text-muted-foreground"
                        onClick={() => setOpenDomain(open ? null : g.id)}
                      >
                        <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} />
                      </button>
                    )}
                  </div>
                  {many && open && (
                    <div className="ml-4 space-y-0.5">
                      {g.mailboxes.map((m) => (
                        <button
                          key={m.id}
                          className={cn("flex w-full items-center gap-2 h-7 px-2 rounded-md text-[13px] hover:bg-sidebar-accent", filters.mailbox === m.id && "bg-sidebar-accent font-medium")}
                          onClick={() => goFilter({ domain: g.id || undefined, mailbox: m.id })}
                        >
                          <span className="flex-1 text-left truncate font-mono text-xs">{m.email}</span>
                          <CountBadge n={c?.by_mailbox[m.id] ?? 0} />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {(me.data?.labels.length ?? 0) > 0 && (
          <div>
            <div className="px-2 pb-1 text-xs text-muted-foreground">Labels</div>
            {me.data!.labels.map((l) => (
              <button
                key={l.id}
                className={cn("flex w-full items-center gap-2.5 h-7 px-2 rounded-md text-[13px] hover:bg-sidebar-accent", filters.label === l.id && "bg-sidebar-accent font-medium")}
                onClick={() => {
                  filters.patch({ label: filters.label === l.id ? undefined : l.id });
                  onNavigate?.();
                }}
              >
                <Tag className="size-3.5 text-muted-foreground" />
                <span className="flex-1 text-left truncate">{l.name}</span>
              </button>
            ))}
          </div>
        )}
      </nav>
      <div className="border-t border-sidebar-border p-2 pb-safe">
        <NavLink to="/settings/domains" onClick={onNavigate} className={({ isActive }) => cn("flex items-center gap-2.5 h-8 px-2 rounded-md text-[13px] hover:bg-sidebar-accent", isActive && "bg-sidebar-accent font-medium")}>
          <Settings className="size-4 text-muted-foreground" /> Settings
        </NavLink>
      </div>
    </div>
  );
}

const FOLDER_ROUTES: Record<string, string> = { "/": "inbox", "/sent": "sent", "/archive": "archive", "/spam": "spam", "/trash": "trash" };

const SHORTCUTS: [string, string][] = [
  ["j / k", "Previous / next conversation"],
  ["Enter · o", "Open conversation"],
  ["e", "Archive"],
  ["#", "Move to trash"],
  ["!", "Mark as spam"],
  ["u", "Toggle unread"],
  ["s", "Needs attention"],
  ["x", "Select conversation"],
  ["r / a / f", "Reply / reply all / forward"],
  ["c", "Compose"],
  ["/", "Search"],
  ["Escape", "Back / close"],
  ["?", "This help"],
];

export function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Keyboard shortcuts" size="sm">
      <div className="grid gap-1.5">
        {SHORTCUTS.map(([k, d]) => (
          <div key={k} className="flex items-center justify-between text-[13px]">
            <span className="text-muted-foreground">{d}</span>
            <Kbd>{k}</Kbd>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export function Shell() {
  const loc = useLocation();
  const groups = useGroups();
  const [navOpen, setNavOpen] = useState(false);
  const compose = useCompose();
  const nav = useNavigate();
  const filters = useFilters();

  const threadMatch = loc.pathname.match(/^\/(inbox|sent|archive|spam|trash|search)\/t\/([^/]+)$/);
  const bareThreadMatch = loc.pathname.match(/^\/t\/([^/]+)$/);
  const threadId = threadMatch?.[2] ?? bareThreadMatch?.[1];
  const threadView = threadMatch?.[1];
  const folder = FOLDER_ROUTES[loc.pathname] ?? (threadView && threadView !== "search" ? threadView : threadId ? "inbox" : undefined);
  const listView = loc.pathname === "/search" || threadView === "search" ? "search" : folder;
  const isMail = !!listView;
  const [help, setHelp] = useState(false);
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth < 1024);
  useEffect(() => {
    const mql = window.matchMedia("(max-width: 1023px)");
    const fn = () => setIsNarrow(mql.matches);
    mql.addEventListener("change", fn);
    return () => mql.removeEventListener("change", fn);
  }, []);

  useEffect(() => setNavOpen(false), [loc.pathname, loc.search]);

  // App badge mirrors the inbox count while the app is open.
  const counts = useCounts();
  useEffect(() => {
    const nav2 = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    const n = counts.data?.inbox ?? 0;
    if (n > 0) void nav2.setAppBadge?.(n).catch(() => {});
    else void nav2.clearAppBadge?.().catch(() => {});
  }, [counts.data?.inbox]);

  useKeys({
    c: () => compose.open({ mailbox_id: filters.mailbox }),
    "/": () => nav("/search"),
    "?": () => setHelp((h) => !h),
  });

  const pageTitle = isMail
    ? FOLDER_LINKS.find((f) => f.folder === folder)?.label ?? "Inbox"
    : loc.pathname === "/drafts"
      ? "Drafts"
      : loc.pathname === "/scheduled"
        ? "Scheduled"
        : loc.pathname === "/search"
          ? "Search"
          : "Settings";

  return (
    <div className="flex h-dvh overflow-hidden">
      <aside className="hidden lg:block w-56 shrink-0 border-r border-sidebar-border">
        <SidebarContent groups={groups} />
      </aside>
      <Sheet open={navOpen} onOpenChange={setNavOpen}>
        <SheetContent side="left" className="w-72 p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>Navigation</SheetTitle>
          </SheetHeader>
          <SidebarContent groups={groups} onNavigate={() => setNavOpen(false)} />
        </SheetContent>
      </Sheet>

      <main className="flex-1 min-w-0 flex flex-col">
        {/* On small screens an open conversation owns the whole viewport — no second app bar. */}
        {!(isNarrow && threadId) && (
          <div className="lg:hidden flex items-center gap-1 h-12 px-2 border-b border-border pt-safe shrink-0">
            <Button variant="ghost" size="icon" aria-label="Menu" onClick={() => setNavOpen(true)}>
              <MenuIcon className="size-5" />
            </Button>
            <div className="flex-1 text-[15px] font-medium truncate">{pageTitle}</div>
            <Button variant="ghost" size="icon" aria-label="Search" onClick={() => nav("/search")}>
              <Search className="size-5" />
            </Button>
          </div>
        )}

        <div className="flex-1 min-h-0 flex">
          {isMail && (
            <>
              {/* The list stays mounted (hidden) while reading on mobile so its scroll position survives Back. */}
              <section className={cn("min-w-0 flex flex-col border-border", isNarrow ? "flex-1" : "w-96 shrink-0 border-r", isNarrow && threadId && "hidden")}>
                {listView === "search" ? (
                  <SearchPage />
                ) : (
                  <FolderPage folder={folder!} activeId={threadId} keysDisabled={!!threadId} key={`${folder}/${filters.domain ?? ""}/${filters.mailbox ?? ""}`} />
                )}
              </section>
              {threadId ? (
                <section className="flex-1 min-w-0 flex flex-col">
                  <ThreadPage key={threadId} id={threadId} />
                </section>
              ) : (
                <section className="hidden lg:flex flex-1 min-w-0 items-center justify-center text-muted-foreground text-sm">Select a conversation</section>
              )}
            </>
          )}
          {!isMail && (
            <section className="flex-1 min-w-0 flex flex-col">
              <Routes>
                <Route path="/drafts" element={<DraftsPage />} />
                <Route path="/scheduled" element={<ScheduledPage />} />
                <Route path="/settings" element={<Navigate to="/settings/domains" replace />} />
                <Route path="/settings/:tab" element={<SettingsPage />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </section>
          )}
        </div>
      </main>

      {isMail && !threadId && (
        <button
          className="lg:hidden fixed right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] size-12 rounded-full bg-primary text-primary-foreground shadow-lg flex items-center justify-center"
          aria-label="Compose"
          onClick={() => compose.open({ mailbox_id: filters.mailbox })}
        >
          <PenSquare className="size-5" />
        </button>
      )}
      <ShortcutHelp open={help} onClose={() => setHelp(false)} />
    </div>
  );
}
