import { useEffect, useMemo, useState } from "react";
import { Route, Routes, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  ArchiveIcon,
  EnvelopeIcon,
  GlobeIcon,
  TrayIcon,
  MagnifyingGlassIcon,
  NotePencilIcon,
  GearSixIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  TagIcon,
  WarningIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { Button, LayerDialog, Sidebar, cn, useSidebar } from "@cloudflare/kumo";
import { useCounts, useMe } from "../api";
import { groupMailboxes, type DomainGroup } from "../lib/domains";
import { DomainTile } from "./DomainTile";
import { useCompose } from "../App";
import FolderPage from "../pages/FolderPage";
import ThreadPage from "../pages/ThreadPage";
import SearchPage from "../pages/SearchPage";
import DraftsPage from "../pages/DraftsPage";
import ScheduledPage from "../pages/ScheduledPage";
import SettingsPage from "../pages/SettingsPage";
import NotFound from "../pages/NotFound";
import { useKeys } from "../lib/keys";
import { syncAppBadge } from "../lib/push";

const FOLDER_LINKS = [
  { path: "/", folder: "inbox", label: "Inbox", icon: TrayIcon },
  { path: "/drafts", folder: "drafts", label: "Drafts", icon: NotePencilIcon },
  { path: "/scheduled", folder: "scheduled", label: "Scheduled", icon: PaperPlaneTiltIcon },
  { path: "/sent", folder: "sent", label: "Sent", icon: EnvelopeIcon },
  { path: "/archive", folder: "archive", label: "Archive", icon: ArchiveIcon },
  { path: "/spam", folder: "spam", label: "Spam", icon: WarningIcon },
  { path: "/trash", folder: "trash", label: "Trash", icon: TrashIcon },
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
  return <Sidebar.MenuBadge>{n}</Sidebar.MenuBadge>;
}

function SidebarNav({ groups }: { groups: DomainGroup[] }) {
  const counts = useCounts();
  const me = useMe();
  const filters = useFilters();
  const compose = useCompose();
  const loc = useLocation();
  const c = counts.data;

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
  const folderCount = (folder: string) =>
    folder === "inbox" ? (c?.inbox ?? 0) : folder === "spam" ? (c?.spam ?? 0) : folder === "drafts" ? (c?.drafts ?? 0) : folder === "scheduled" ? (c?.scheduled ?? 0) : 0;

  return (
    <>
      <Sidebar.Header>
        <span className="text-base font-semibold">heyflare</span>
      </Sidebar.Header>
      <Sidebar.Content>
        <Button variant="primary" icon={PencilSimpleIcon} className="m-2" onClick={() => compose.open({ mailbox_id: filters.mailbox })}>
          Compose
        </Button>
        <Sidebar.Group>
          <Sidebar.Menu>
            <Sidebar.MenuButton icon={MagnifyingGlassIcon} href={`/search${keepParams()}`} active={loc.pathname.startsWith("/search")}>
              Search
            </Sidebar.MenuButton>
            {FOLDER_LINKS.map(({ path, folder, label, icon }) => (
              <Sidebar.MenuButton
                key={path}
                icon={icon}
                href={`${path}${keepParams()}`}
                active={path === "/" ? loc.pathname === "/" || loc.pathname.startsWith("/inbox") || loc.pathname.startsWith("/t/") : loc.pathname.startsWith(path)}
              >
                <span className="flex-1 truncate">{label}</span>
                <CountBadge n={folderCount(folder)} />
              </Sidebar.MenuButton>
            ))}
          </Sidebar.Menu>
        </Sidebar.Group>

        {groups.length > 0 && (
          <Sidebar.Group>
            <Sidebar.GroupLabel>Domains</Sidebar.GroupLabel>
            <Sidebar.Menu>
              <Sidebar.MenuButton icon={GlobeIcon} active={!filters.domain && !filters.mailbox} onClick={() => filters.patch({ domain: undefined, mailbox: undefined })}>
                All domains
              </Sidebar.MenuButton>
              {groups.map((g, gi) => {
                const many = g.mailboxes.length > 1;
                const tile = <DomainTile name={g.name} index={gi} size={16} />;
                if (!many) {
                  return (
                    <Sidebar.MenuButton key={g.id} icon={tile} active={filters.domain === g.id || filters.mailbox === g.mailboxes[0]?.id} onClick={() => filters.patch({ domain: g.id, mailbox: undefined })}>
                      <span className="flex-1 truncate">{g.name}</span>
                      <CountBadge n={countsFor(g)} />
                    </Sidebar.MenuButton>
                  );
                }
                return (
                  <Sidebar.MenuItem key={g.id}>
                    <Sidebar.Collapsible defaultOpen={!!filters.domain && filters.domain === g.id}>
                      <Sidebar.CollapsibleTrigger
                        render={
                          <Sidebar.MenuButton
                            icon={tile}
                            active={filters.domain === g.id}
                            onClick={() => filters.patch({ domain: g.id, mailbox: undefined })}
                          >
                            <span className="flex-1 truncate">{g.name}</span>
                            <CountBadge n={countsFor(g)} />
                            <Sidebar.MenuChevron />
                          </Sidebar.MenuButton>
                        }
                      />
                      <Sidebar.CollapsibleContent>
                        <Sidebar.MenuSub>
                          {g.mailboxes.map((m) => (
                            <Sidebar.MenuSubButton key={m.id} active={filters.mailbox === m.id} onClick={() => filters.patch({ domain: g.id, mailbox: m.id })}>
                              <span className="flex-1 truncate font-mono text-xs">{m.email}</span>
                              <CountBadge n={c?.by_mailbox[m.id] ?? 0} />
                            </Sidebar.MenuSubButton>
                          ))}
                        </Sidebar.MenuSub>
                      </Sidebar.CollapsibleContent>
                    </Sidebar.Collapsible>
                  </Sidebar.MenuItem>
                );
              })}
            </Sidebar.Menu>
          </Sidebar.Group>
        )}

        {(me.data?.labels.length ?? 0) > 0 && (
          <Sidebar.Group>
            <Sidebar.GroupLabel>Labels</Sidebar.GroupLabel>
            <Sidebar.Menu>
              {me.data!.labels.map((l) => (
                <Sidebar.MenuButton key={l.id} icon={TagIcon} active={filters.label === l.id} onClick={() => filters.patch({ label: filters.label === l.id ? undefined : l.id })}>
                  {l.name}
                </Sidebar.MenuButton>
              ))}
            </Sidebar.Menu>
          </Sidebar.Group>
        )}
      </Sidebar.Content>
      <Sidebar.Footer>
        <Sidebar.Menu>
          <Sidebar.MenuButton icon={GearSixIcon} href="/settings/domains" active={loc.pathname.startsWith("/settings")}>
            Settings
          </Sidebar.MenuButton>
        </Sidebar.Menu>
      </Sidebar.Footer>
    </>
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

export function Shell() {
  const groups = useGroups();
  const [help, setHelp] = useState(false);
  useKeys({ "?": () => setHelp((h) => !h) });

  // The app badge mirrors the inbox count while the app is open.
  const inbox = useCounts().data?.inbox;
  useEffect(() => void syncAppBadge(inbox ?? 0), [inbox]);

  return (
    <Sidebar.Provider defaultOpen collapsible="offcanvas" mobileBreakpoint={1024} className="flex h-dvh overflow-hidden bg-kumo-base pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] text-kumo-default">
      <Sidebar>
        <SidebarNav groups={groups} />
      </Sidebar>
      <Main />
      <ShortcutHelp open={help} onOpenChange={setHelp} />
    </Sidebar.Provider>
  );
}

function Main() {
  const loc = useLocation();
  const nav = useNavigate();
  const compose = useCompose();
  const filters = useFilters();
  const { setOpenMobile, openMobile, isMobile } = useSidebar();
  useEffect(() => setOpenMobile(false), [loc.pathname, loc.search, setOpenMobile]);
  useKeys({
    c: () => compose.open({ mailbox_id: filters.mailbox }),
    "/": () => nav("/search"),
  });

  // Threads open next to their list: /<list>/t/<id>. Notifications link to a bare /t/<id>.
  const [, view = "inbox", threadId] = loc.pathname.match(/^(?:\/(inbox|sent|archive|spam|trash|search))?\/t\/([^/]+)$/) ?? [];
  const list = threadId ? view : loc.pathname === "/search" ? "search" : FOLDER_ROUTES[loc.pathname];
  const title = list === "search" ? "Search" : (FOLDER_LINKS.find((f) => f.folder === list || f.path === loc.pathname)?.label ?? "Settings");

  return (
    <main className="group/main flex min-w-0 flex-1 flex-col" inert={isMobile && openMobile}>
      {/* On small screens an open conversation owns the whole viewport — no second app bar. */}
      {!(isMobile && threadId) && (
        <div className="flex h-12 shrink-0 items-center gap-1 border-b border-kumo-line px-2 pt-safe lg:hidden">
          <Sidebar.Trigger aria-label="Menu" />
          <div className="flex-1 truncate text-base">{title}</div>
          <Button variant="ghost" shape="square" aria-label="Search" icon={<MagnifyingGlassIcon />} onClick={() => nav("/search")} />
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {list ? (
          <>
            {/* The list stays mounted (hidden) while reading on mobile so its scroll position survives Back. */}
            <section className={cn("flex min-w-0 flex-col border-kumo-line", isMobile ? "flex-1" : "w-96 shrink-0 border-r", isMobile && threadId && "hidden")}>
              {list === "search" ? (
                <SearchPage />
              ) : (
                <FolderPage folder={list} activeId={threadId} keysDisabled={!!threadId} key={`${list}/${filters.domain ?? ""}/${filters.mailbox ?? ""}`} />
              )}
            </section>
            {threadId ? (
              <section className="flex min-w-0 flex-1 flex-col">
                <ThreadPage key={threadId} id={threadId} />
              </section>
            ) : (
              <section className="hidden min-w-0 flex-1 items-center justify-center text-sm text-kumo-subtle lg:flex">Select a conversation</section>
            )}
          </>
        ) : (
          <section className="flex min-w-0 flex-1 flex-col">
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

      {list && !threadId && (
        <Button
          variant="primary"
          shape="circle"
          size="lg"
          icon={<PencilSimpleIcon size={20} />}
          aria-label="Compose"
          className="fixed right-[calc(1rem+env(safe-area-inset-right))] bottom-[calc(1rem+env(safe-area-inset-bottom))] group-has-[[role=toolbar]]/main:hidden lg:hidden"
          onClick={() => compose.open({ mailbox_id: filters.mailbox })}
        />
      )}
    </main>
  );
}

function ShortcutHelp({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <LayerDialog.Root open={open} onOpenChange={onOpenChange}>
      <LayerDialog.Content size="sm">
        <LayerDialog.Title>Keyboard shortcuts</LayerDialog.Title>
        <LayerDialog.Body>
          <div className="grid gap-1.5">
            {SHORTCUTS.map(([k, d]) => (
              <div key={k} className="flex items-center justify-between text-sm">
                <span className="text-kumo-subtle">{d}</span>
                <kbd className="rounded border border-kumo-line bg-kumo-recessed px-1.5 py-0.5 font-mono text-xs text-kumo-subtle">{k}</kbd>
              </div>
            ))}
          </div>
        </LayerDialog.Body>
      </LayerDialog.Content>
    </LayerDialog.Root>
  );
}
