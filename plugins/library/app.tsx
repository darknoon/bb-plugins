// Library — the page, its left-hand nav, and the item rows and cards.
//
// Built from bb's own resource-list components (vendored under
// components/ui/resource, the same ones Skills, Plugins and Automations use)
// and bb's section-sidebar row classes, so it reads as part of bb.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  definePluginApp,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  experimental_usePluginId as usePluginId,
  experimental_copyToClipboard as copyToClipboard,
  useBbNavigate,
  type ExperimentalPageTitle,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  ResourceControlButton,
  ResourceListPanel,
  ResourceListState,
  ResourceMeta,
  ResourceOverflowMenu,
  ResourceRow,
  ResourceSortMenuItems,
  ResourceToolbar,
  type ResourceOverflowMenuItem,
} from "@/components/ui/resource-list";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ResourceInfiniteScrollSentinel } from "@/components/ui/resource-pagination";
import { ScrollArea } from "@/components/ui/scroll-area";
import { CHROME_SECTION_LABEL_CLASS } from "@/components/ui/chrome-style-tokens";
import {
  PROJECT_LIST_ACTION_BUTTON_CLASS,
  SIDEBAR_STANDARD_ROW_PADDING_CLASS,
} from "@/components/ui/sidebar-row-classes";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@/components/ui/coarse-pointer-sizing";
import { cn } from "@/lib/utils";
import { libraryContract, type LibraryItemWire, type LibraryScope, type LibrarySort } from "./contract";
import type { TabId } from "./src/kinds";
import { formatBytes, formatItemDate, parseSubPath, scopeSubPath } from "./src/format";
import { LibraryGridCard } from "./src/card";

const PANEL_PATH = "library";
const PAGE_SIZE = 100;
const VIEW_STORAGE_KEY = "bb-library:view";

type ViewMode = "list" | "grid";

const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: "all", label: "All" },
  { id: "markdown", label: "Pages" },
  { id: "canvas", label: "Canvases" },
  { id: "html", label: "HTML" },
  { id: "image", label: "Images" },
];

function kindIcon(pluginId: string, kind: LibraryItemWire["kind"]): string {
  switch (kind) {
    case "markdown":
      return `${pluginId}/page`;
    case "canvas":
      return `${pluginId}/canvas`;
    case "html":
      return "Globe";
    case "image":
      return `${pluginId}/image`;
  }
}

function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function useStoredView(): [ViewMode, (mode: ViewMode) => void] {
  const [view, setView] = useState<ViewMode>(() => {
    try {
      return window.localStorage.getItem(VIEW_STORAGE_KEY) === "grid" ? "grid" : "list";
    } catch {
      return "list";
    }
  });
  const update = useCallback((mode: ViewMode) => {
    setView(mode);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, mode);
    } catch {
      // Private mode: keep it for this session only.
    }
  }, []);
  return [view, update];
}

function useSidebarData() {
  return useRpcQuery({ contract: libraryContract, method: "library_sidebar", input: null });
}

/** Open an item in bb's side panel with the user's default opener, and remember it. */
function useOpenItem() {
  const navigate = useBbNavigate();
  const record = useRpcMutation({ contract: libraryContract, method: "library_open" });
  return useCallback(
    (item: LibraryItemWire) => {
      if (item.openTarget === null) return;
      navigate.experimental_openFilePreview({ target: item.openTarget, location: null });
      void record.mutate({ id: item.id }).catch(() => undefined);
    },
    [navigate, record],
  );
}

function thumbUrl(pluginId: string, item: LibraryItemWire): string {
  return `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/file?id=${encodeURIComponent(item.id)}&thumb=1`;
}

/** Leading visual for a list row: a 32px circle holding the image, or the kind glyph on a wash. */
function RowThumb({ item }: { item: LibraryItemWire }) {
  const pluginId = usePluginId();
  const [failed, setFailed] = useState(false);
  if (item.kind === "image" && !failed) {
    return (
      <img
        src={thumbUrl(pluginId, item)}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        className="size-8 rounded-full object-cover ring-1 ring-border/60"
      />
    );
  }
  return (
    <span className="flex size-8 items-center justify-center rounded-full bg-surface-recessed">
      <Icon name={kindIcon(pluginId, item.kind)} className="size-4 text-muted-foreground" aria-hidden />
    </span>
  );
}

/** Where the item came from: the owning thread (a link), or its vault. */
function ItemOwner({ item, compact = false }: { item: LibraryItemWire; compact?: boolean }) {
  const navigate = useBbNavigate();
  const pluginId = usePluginId();
  const owner = item.owner;
  const base = cn(
    "inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground",
    compact ? "max-w-full" : "max-w-56",
  );
  if (owner?.kind === "thread") {
    const label = owner.title ?? (owner.deleted ? "Deleted thread" : "Thread");
    if (owner.deleted) {
      return (
        <span className={base} title={owner.threadId}>
          <Icon name="MessageSquare" className="size-3.5 shrink-0 opacity-70" aria-hidden />
          <span className="truncate italic">{label}</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        data-row-action
        title={owner.projectName === null ? label : `${label} · ${owner.projectName}`}
        onClick={(event) => {
          event.stopPropagation();
          navigate.toThread(owner.threadId);
        }}
        className={cn(
          base,
          "relative cursor-pointer rounded-sm hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        )}
      >
        <Icon name="MessageSquare" className="size-3.5 shrink-0 opacity-70" aria-hidden />
        <span className="truncate">{label}</span>
      </button>
    );
  }
  return (
    <span className={base} title={item.folder}>
      <Icon name={item.sourceId === "threads" ? "Folder" : `${pluginId}/vault`} className="size-3.5 shrink-0 opacity-70" aria-hidden />
      <span className="truncate">{item.sourceLabel}</span>
    </span>
  );
}

function itemMenu(
  item: LibraryItemWire,
  actions: { open: () => void; openThread: (threadId: string) => void; copyPath: () => void },
): ResourceOverflowMenuItem[] {
  const items: ResourceOverflowMenuItem[] = [
    { label: "Open", icon: "PanelRight", disabled: item.openTarget === null, onSelect: actions.open },
  ];
  if (item.owner?.kind === "thread" && !item.owner.deleted) {
    const threadId = item.owner.threadId;
    items.push({ label: "Open thread", icon: "MessageSquare", onSelect: () => actions.openThread(threadId) });
  }
  items.push({ label: "Copy path", icon: "Copy", onSelect: actions.copyPath });
  return items;
}

function itemMeta(item: LibraryItemWire, now: number): ReactNode {
  return (
    <ResourceMeta
      items={[
        formatItemDate(item.modifiedAtMs, now),
        formatBytes(item.sizeBytes),
        item.folder === "" ? null : <span title={item.folder}>{item.folder}</span>,
      ]}
    />
  );
}

function useItemActions(item: LibraryItemWire, open: (item: LibraryItemWire) => void) {
  const navigate = useBbNavigate();
  return useMemo(
    () => ({
      open: () => open(item),
      openThread: (threadId: string) => navigate.toThread(threadId),
      copyPath: () => {
        const target = item.openTarget;
        const text = target === null ? item.path : target.kind === "thread-storage" ? `${target.threadId}/${target.path}` : target.path;
        void copyToClipboard({ text });
      },
    }),
    [item, navigate, open],
  );
}

function LibraryRow({ item, now, onOpen }: { item: LibraryItemWire; now: number; onOpen: (item: LibraryItemWire) => void }) {
  const actions = useItemActions(item, onOpen);
  return (
    <ResourceRow
      leading={<RowThumb item={item} />}
      leadingSize="lg"
      className="px-4"
      title={item.title}
      description={itemMeta(item, now)}
      openLabel={`Open ${item.title}`}
      onOpen={actions.open}
      muted={item.openTarget === null}
      trailingMeta={<ItemOwner item={item} />}
      actions={<ResourceOverflowMenu label={`${item.title} actions`} items={itemMenu(item, actions)} />}
    />
  );
}

function cardTooltip(item: LibraryItemWire, now: number): string {
  const owner = item.owner;
  const from =
    owner?.kind === "thread"
      ? (owner.title ?? (owner.deleted ? "Deleted thread" : "Thread"))
      : item.folder === ""
        ? item.sourceLabel
        : `${item.sourceLabel} · ${item.folder}`;
  return `${item.title}\n${from}\n${formatItemDate(item.modifiedAtMs, now)} · ${formatBytes(item.sizeBytes)}`;
}

function LibraryCard({ item, now, onOpen }: { item: LibraryItemWire; now: number; onOpen: (item: LibraryItemWire) => void }) {
  const actions = useItemActions(item, onOpen);
  return (
    <LibraryGridCard
      item={item}
      tooltip={cardTooltip(item, now)}
      onOpen={actions.open}
      menu={<ResourceOverflowMenu label={`${item.title} actions`} items={itemMenu(item, actions)} />}
    />
  );
}

function statusTooltip(status: LibraryStatus): string {
  if (status.phase === "scanning" && status.lastScanMs === null) return "Indexing…";
  const took = status.lastScanMs === null ? "" : ` in ${(status.lastScanMs / 1000).toFixed(1)} s`;
  return `Rescan · ${status.itemCount.toLocaleString()} files indexed${took}${status.watching ? ", watching for changes" : ""}`;
}

type LibraryStatus = { itemCount: number; lastScanMs: number | null; watching: boolean; phase: string };

const MENU_LABEL_CLASS = "text-xs font-normal text-subtle-foreground";

/** One menu for everything that narrows or arranges the results: type, sort, view, rescan. */
function LibraryFilterMenu({
  tab,
  counts,
  onTabChange,
  sort,
  direction,
  onSortChange,
  view,
  onViewChange,
  status,
  rescanning,
  onRescan,
}: {
  tab: TabId;
  counts: Record<TabId, number> | undefined;
  onTabChange: (tab: TabId) => void;
  sort: LibrarySort;
  direction: "asc" | "desc";
  onSortChange: (sort: string) => void;
  view: ViewMode;
  onViewChange: (view: ViewMode) => void;
  status: LibraryStatus | undefined;
  rescanning: boolean;
  onRescan: () => void;
}) {
  const [open, setOpen] = useState(false);
  const activeTab = TABS.find((candidate) => candidate.id === tab);
  const filtered = tab !== "all";
  return (
    <DropdownMenu onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <ResourceControlButton
          label={filtered ? `Filter: ${activeTab?.label ?? tab}` : "Filter and sort"}
          icon="SlidersHorizontal"
          text={filtered ? activeTab?.label : undefined}
          active={filtered}
          open={open}
          className={filtered || open ? undefined : "border-border"}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle="Filter" className="min-w-52">
        <DropdownMenuLabel className={MENU_LABEL_CLASS}>Type</DropdownMenuLabel>
        {TABS.map((candidate) => (
          <DropdownMenuItem
            key={candidate.id}
            role="menuitemradio"
            aria-checked={candidate.id === tab}
            onSelect={(event) => {
              event.preventDefault();
              onTabChange(candidate.id);
            }}
            className="flex items-center gap-3"
          >
            <span className="flex-1">{candidate.label}</span>
            {counts === undefined ? null : (
              <span className="text-2xs text-subtle-foreground tabular-nums">{counts[candidate.id].toLocaleString()}</span>
            )}
            <Icon
              name="Check"
              aria-hidden
              className={cn("size-4 text-subtle-foreground", candidate.id === tab ? "opacity-100" : "opacity-0")}
            />
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <ResourceSortMenuItems
          value={sort}
          direction={direction}
          options={[
            { id: "modified", label: "Last modified" },
            { id: "name", label: "Name" },
          ]}
          onChange={onSortChange}
        />
        <DropdownMenuSeparator />
        <DropdownMenuLabel className={MENU_LABEL_CLASS}>View</DropdownMenuLabel>
        {(["list", "grid"] as const).map((mode) => (
          <DropdownMenuItem
            key={mode}
            role="menuitemradio"
            aria-checked={view === mode}
            onSelect={(event) => {
              event.preventDefault();
              onViewChange(mode);
            }}
            className="flex items-center gap-3"
          >
            <span className="flex-1">{mode === "list" ? "List" : "Grid"}</span>
            <Icon
              name="Check"
              aria-hidden
              className={cn("size-4 text-subtle-foreground", view === mode ? "opacity-100" : "opacity-0")}
            />
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={rescanning}
          title={status === undefined ? undefined : statusTooltip(status)}
          onSelect={(event) => {
            event.preventDefault();
            onRescan();
          }}
          className="flex items-center gap-3"
        >
          <span className="flex-1">{rescanning ? "Rescanning…" : "Rescan"}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function LibraryPage({ subPath }: PluginNavPanelProps) {
  const scope = useMemo(() => parseSubPath(subPath), [subPath]);
  const sidebar = useSidebarData();
  const [tab, setTab] = useState<TabId>("all");
  const [text, setText] = useState("");
  const [sort, setSort] = useState<LibrarySort>("modified");
  const [direction, setDirection] = useState<"asc" | "desc">("desc");
  const [view, setView] = useStoredView();
  const debouncedText = useDebounced(text, 150);
  const resetKey = `${subPath}|${tab}|${debouncedText}|${sort}|${direction}`;
  const [paging, setPaging] = useState({ key: resetKey, limit: PAGE_SIZE });
  const limit = paging.key === resetKey ? paging.limit : PAGE_SIZE;
  const query = useRpcQuery({
    contract: libraryContract,
    method: "library_query",
    input: { scope, tab, text: debouncedText, sort, direction, limit },
  });
  const rescan = useRpcMutation({ contract: libraryContract, method: "library_rescan" });
  const open = useOpenItem();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => setNow(Date.now()), [query.data]);

  const data = query.data;
  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const handleSortChange = (next: string) => {
    if (next !== "modified" && next !== "name") return;
    if (next === sort) {
      setDirection((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }
    setSort(next);
    setDirection(next === "modified" ? "desc" : "asc");
  };

  const emptyMessage =
    debouncedText.trim() !== ""
      ? `Nothing matches "${debouncedText.trim()}"`
      : tab === "all"
        ? "No docs here yet."
        : `No ${TABS.find((candidate) => candidate.id === tab)?.label.toLowerCase() ?? "items"} here yet.`;

  const body =
    query.error !== null && data === undefined ? (
      <ResourceListState state="error" message="Couldn't load the library." onRetry={() => void query.refetch()} />
    ) : data === undefined ? (
      <ResourceListState state="loading" message="Indexing your library" loadingRows={8} />
    ) : items.length === 0 ? (
      <ResourceListState state="empty" message={emptyMessage} />
    ) : (
      <>
        {view === "list" ? (
          // Full-bleed dividers: the panel drops its side padding and each row carries it.
          <ResourceListPanel className="px-0">
            {items.map((item) => (
              <LibraryRow key={item.id} item={item} now={now} onOpen={open} />
            ))}
          </ResourceListPanel>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-x-4 gap-y-6 pt-2">
            {items.map((item) => (
              <LibraryCard key={item.id} item={item} now={now} onOpen={open} />
            ))}
          </div>
        )}
        <ResourceInfiniteScrollSentinel
          itemCount={items.length}
          hasMore={items.length < total && limit < 2000}
          loading={query.isFetching && items.length < Math.min(total, limit)}
          onLoadMore={() => setPaging({ key: resetKey, limit: Math.min(2000, limit + PAGE_SIZE) })}
        />
      </>
    );

  const status = data?.status ?? sidebar.data?.status;
  return (
    // One scroller for the whole page, full panel width, so its scrollbar sits at the
    // panel's edge and the search row scrolls away with the results.
    // Spacing sits on an 8px grid; the column is capped so rows stay readable.
    <ScrollArea
      type="scroll"
      scrollHideDelay={600}
      className="h-full min-h-0 flex-1"
      scrollbarClassName="w-2"
      viewportProps={{
        id: "library-results",
        className: "overscroll-contain",
        "data-resource-collection-scroll": true,
      }}
    >
      <div className="mx-auto box-border flex w-full max-w-3xl flex-col gap-4 px-4 pb-8 pt-6 md:px-6">
        {/* Search gets a wash and the same stroke as the list panel, so the two read as one set of lines. */}
        <div className="[&_input]:border-border [&_input]:bg-surface-recessed/60">
          <ResourceToolbar
            searchValue={text}
            searchPlaceholder="Search the library"
            searchLabel="Search titles, paths and threads"
            onSearchChange={setText}
            controls={
              <LibraryFilterMenu
                tab={tab}
                counts={data?.counts}
                onTabChange={setTab}
                sort={sort}
                direction={direction}
                onSortChange={handleSortChange}
                view={view}
                onViewChange={setView}
                status={status}
                rescanning={rescan.isPending || status?.phase === "scanning"}
                onRescan={() => void rescan.mutate(null).catch(() => undefined)}
              />
            }
          />
        </div>
        <div>{body}</div>
      </div>
    </ScrollArea>
  );
}

// ---------------------------------------------------------------------------
// Left nav (experimental_sidebar): All / Sources / Projects / Recents.

function NavIcon({ name }: { name: string }) {
  return <Icon name={name} className={COARSE_POINTER_ICON_SIZE_CLASS} aria-hidden />;
}

function NavLabel({ children }: { children: ReactNode }) {
  return <div className={cn(CHROME_SECTION_LABEL_CLASS, SIDEBAR_STANDARD_ROW_PADDING_CLASS)}>{children}</div>;
}

/** Copy of bb's SectionSidebarRow (Settings/Plugins/Skills), as a button. */
function NavRow({
  active,
  icon,
  label,
  count,
  onClick,
}: {
  active: boolean;
  icon: string;
  label: string;
  count?: number;
  onClick: () => void;
}) {
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-current={active ? "page" : undefined}
      className={cn(PROJECT_LIST_ACTION_BUTTON_CLASS, "w-full", active && "bg-sidebar-accent text-sidebar-foreground")}
      onClick={onClick}
    >
      <NavIcon name={icon} />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {count === undefined ? null : (
        <span className="shrink-0 pr-2 text-2xs text-subtle-foreground tabular-nums">{count.toLocaleString()}</span>
      )}
    </Button>
  );
}

const RECENTS_VISIBLE = 8;

function LibrarySidebar({ subPath }: PluginNavPanelProps) {
  const pluginId = usePluginId();
  const navigate = useBbNavigate();
  const scope = parseSubPath(subPath);
  const sidebar = useSidebarData();
  const open = useOpenItem();
  const [showAllRecents, setShowAllRecents] = useState(false);
  const go = (next: LibraryScope) => navigate.toPluginPanel(PANEL_PATH, { subPath: scopeSubPath(next) });
  const data = sidebar.data;
  const recents = data?.recents ?? [];
  const visibleRecents = showAllRecents ? recents : recents.slice(0, RECENTS_VISIBLE);
  return (
    <>
      <div className="mt-1 space-y-0.5">
        <NavRow active={scope.kind === "all"} icon="Layers" label="All" onClick={() => go({ kind: "all" })} />
      </div>
      {data !== undefined && data.sources.length > 0 ? (
        <>
          <div className="mt-4">
            <NavLabel>Sources</NavLabel>
          </div>
          <div className="mt-1 space-y-0.5">
            {data.sources.map((source) => (
              <NavRow
                key={source.id}
                active={scope.kind === "source" && scope.sourceId === source.id}
                icon={source.kind === "threads" ? "MessageSquare" : `${pluginId}/vault`}
                label={source.label}
                count={source.count}
                onClick={() => go({ kind: "source", sourceId: source.id })}
              />
            ))}
          </div>
        </>
      ) : null}
      {data !== undefined && data.projects.length > 0 ? (
        <>
          <div className="mt-4">
            <NavLabel>Projects</NavLabel>
          </div>
          <div className="mt-1 space-y-0.5">
            {data.projects.map((project) => (
              <NavRow
                key={project.id}
                active={scope.kind === "project" && scope.projectId === project.id}
                icon="Folder"
                label={project.name}
                count={project.count}
                onClick={() => go({ kind: "project", projectId: project.id })}
              />
            ))}
          </div>
        </>
      ) : null}
      {recents.length > 0 ? (
        <>
          <div className="mt-4">
            <NavLabel>Recents</NavLabel>
          </div>
          <div className="mt-1 space-y-0.5">
            {visibleRecents.map((item) => (
              <NavRow
                key={item.id}
                active={false}
                icon={kindIcon(pluginId, item.kind)}
                label={item.title}
                onClick={() => open(item)}
              />
            ))}
            {recents.length > RECENTS_VISIBLE ? (
              <NavRow
                active={false}
                icon={showAllRecents ? "ChevronUp" : "MoreHorizontal"}
                label={showAllRecents ? "Show less" : "Show more"}
                onClick={() => setShowAllRecents((current) => !current)}
              />
            ) : null}
          </div>
        </>
      ) : null}
    </>
  );
}

function useLibraryPageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle | null {
  const scope = parseSubPath(subPath);
  const sidebar = useSidebarData();
  if (scope.kind === "all") return null;
  const name =
    scope.kind === "source"
      ? sidebar.data?.sources.find((source) => source.id === scope.sourceId)?.label
      : sidebar.data?.projects.find((project) => project.id === scope.projectId)?.name;
  return name === undefined ? null : { title: name };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "library",
    title: "Library",
    icon: "library",
    path: PANEL_PATH,
    component: LibraryPage,
    experimental_sidebar: LibrarySidebar,
    experimental_usePageTitle: useLibraryPageTitle,
  });
});
