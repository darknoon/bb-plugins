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
  ResourceCollectionPage,
  ResourceCollectionViewport,
  ResourceControlButton,
  ResourceListPanel,
  ResourceListState,
  ResourceMeta,
  ResourceOverflowMenu,
  ResourceRow,
  ResourceSortMenu,
  ResourceToolbar,
  type ResourceOverflowMenuItem,
} from "@/components/ui/resource-list";
import { ResourceInfiniteScrollSentinel } from "@/components/ui/resource-pagination";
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

const PANEL_PATH = "library";
const PAGE_SIZE = 100;
const VIEW_STORAGE_KEY = "bb-library:view";
const PAGE_BAND_CLASSES = "mx-auto w-full max-w-5xl";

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

/** Small leading visual for a list row: the image itself, or the kind glyph. */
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
        className="size-6 rounded-sm border border-border object-cover"
      />
    );
  }
  return <Icon name={kindIcon(pluginId, item.kind)} className="size-4 text-muted-foreground" aria-hidden />;
}

/** Card thumbnail: image, a "mini page" of the doc's first lines, or the kind glyph. */
function CardThumb({ item }: { item: LibraryItemWire }) {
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
        className="size-full object-cover"
      />
    );
  }
  if ((item.kind === "markdown" || item.kind === "canvas") && item.lines.length > 0) {
    return (
      <div aria-hidden className="mx-auto h-full w-[78%] overflow-hidden rounded-t-sm border-x border-t border-border bg-background px-2.5 pt-2.5 shadow-xs translate-y-3">
        <div className="truncate text-[9px] font-semibold leading-tight text-foreground">{item.title}</div>
        <div className="mt-1 space-y-0.5">
          {item.lines.slice(0, 7).map((line, index) => (
            <div key={index} className="line-clamp-2 text-[7px] leading-snug text-muted-foreground">
              {line}
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="flex size-full items-center justify-center">
      <Icon name={kindIcon(pluginId, item.kind)} className="size-6 text-subtle-foreground" aria-hidden />
    </div>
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

function LibraryCard({ item, now, onOpen }: { item: LibraryItemWire; now: number; onOpen: (item: LibraryItemWire) => void }) {
  const actions = useItemActions(item, onOpen);
  return (
    <div
      data-library-card
      className="group relative flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card text-left transition-[border-color,box-shadow,background-color] duration-150 hover:border-foreground/30 hover:shadow-sm"
    >
      <button
        type="button"
        aria-label={`Open ${item.title}`}
        onClick={actions.open}
        className="absolute inset-0 z-[1] cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <div className="pointer-events-none aspect-[4/3] overflow-hidden border-b border-border bg-surface-recessed">
        <CardThumb item={item} />
      </div>
      <div className="pointer-events-none min-w-0 space-y-1 p-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{item.title}</span>
        </div>
        <div className="truncate text-xs text-muted-foreground">
          {formatItemDate(item.modifiedAtMs, now)} · {formatBytes(item.sizeBytes)}
        </div>
        <div className="pointer-events-auto relative z-[2] flex min-w-0">
          <ItemOwner item={item} compact />
        </div>
      </div>
      <div className="absolute right-1.5 top-1.5 z-[2] rounded-md bg-card/90 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
        <ResourceOverflowMenu label={`${item.title} actions`} items={itemMenu(item, actions)} />
      </div>
    </div>
  );
}

function scopeDescription(scope: LibraryScope, sidebar: ReturnType<typeof useSidebarData>["data"]): string {
  if (scope.kind === "source") {
    const source = sidebar?.sources.find((candidate) => candidate.id === scope.sourceId);
    if (source?.kind === "threads") return "Docs, canvases, pages and images agents saved in thread storage on this server.";
    if (source !== undefined) return `Notes and files in ${source.description}.`;
  }
  if (scope.kind === "project") {
    const project = sidebar?.projects.find((candidate) => candidate.id === scope.projectId);
    return `Files agents saved in threads of ${project?.name ?? "this project"}.`;
  }
  return "Everything your agents wrote in their threads and the notes in your vaults. Opens in your default editor.";
}

function statusTooltip(status: { itemCount: number; lastScanMs: number | null; watching: boolean; phase: string }): string {
  if (status.phase === "scanning" && status.lastScanMs === null) return "Indexing…";
  const took = status.lastScanMs === null ? "" : ` in ${(status.lastScanMs / 1000).toFixed(1)} s`;
  return `Rescan · ${status.itemCount.toLocaleString()} files indexed${took}${status.watching ? ", watching for changes" : ""}`;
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
          <ResourceListPanel>
            {items.map((item) => (
              <LibraryRow key={item.id} item={item} now={now} onOpen={open} />
            ))}
          </ResourceListPanel>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-2.5">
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
    <div className="h-full min-h-0 flex-1 overflow-hidden">
      <div className="mx-auto box-border flex h-full min-h-0 w-full max-w-5xl flex-col px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <ResourceCollectionPage
          id="library"
          description={scopeDescription(scope, sidebar.data)}
          bandClassName={PAGE_BAND_CLASSES}
          modes={TABS.map((candidate) => ({
            id: candidate.id,
            label: candidate.label,
            count: data === undefined ? "pending" : data.counts[candidate.id],
          }))}
          activeMode={tab}
          onModeChange={setTab}
          actions={
            <>
              <ResourceControlButton
                label="List view"
                icon="ListView"
                active={view === "list"}
                aria-pressed={view === "list"}
                onClick={() => setView("list")}
              />
              <ResourceControlButton
                label="Grid view"
                icon="GridView"
                active={view === "grid"}
                aria-pressed={view === "grid"}
                onClick={() => setView("grid")}
              />
            </>
          }
        >
          <ResourceCollectionViewport
            scrollId="library-results"
            bandClassName={PAGE_BAND_CLASSES}
            toolbar={
              <ResourceToolbar
                searchValue={text}
                searchPlaceholder="Search titles, paths and threads"
                searchLabel="Search the library"
                onSearchChange={setText}
                controls={
                  <>
                    <ResourceSortMenu
                      value={sort}
                      direction={direction}
                      compact
                      options={[
                        { id: "modified", label: "Last modified" },
                        { id: "name", label: "Name" },
                      ]}
                      onChange={handleSortChange}
                    />
                    <ResourceControlButton
                      label="Rescan"
                      icon={rescan.isPending || status?.phase === "scanning" ? "Loading" : "RotateCcw"}
                      className={rescan.isPending || status?.phase === "scanning" ? "[&_[data-icon-root]]:animate-spin" : undefined}
                      tooltip={status === undefined ? "Rescan" : statusTooltip(status)}
                      disabled={rescan.isPending}
                      onClick={() => void rescan.mutate(null).catch(() => undefined)}
                    />
                  </>
                }
              />
            }
          >
            <div className={cn(PAGE_BAND_CLASSES, "pb-2")}>{body}</div>
          </ResourceCollectionViewport>
        </ResourceCollectionPage>
      </div>
    </div>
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
