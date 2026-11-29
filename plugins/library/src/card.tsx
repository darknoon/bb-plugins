// Grid cards: a 3:2 preview of the file's real content (rendered Markdown, a
// drawn canvas, the HTML page, the image) with only the title under it.
//
// Everything is lazy. A card mounts its preview once it comes within a few
// rows of the scroll viewport (a few per frame, on-screen cards first, so a
// fast scroll never renders a screenful at once) and keeps it until it's far
// away again. Preview data is fetched once per file version (module cache),
// and HTML cards share a small pool of iframe slots so a long grid never holds
// more than a screenful of live pages.
import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import type { LibraryItemWire } from "../contract";
import { extensionOf } from "./kinds";
import type { CanvasPreviewEdge, CanvasPreviewNode, CanvasSide, ItemPreview } from "./preview";

/** Width Markdown is laid out at before it's scaled down to the card. */
const MARKDOWN_CONTENT_WIDTH = 560;
/** Desktop width HTML pages render at before scaling. */
const HTML_CONTENT_WIDTH = 1280;
/** Live HTML iframes at once, across the whole grid. */
export const MAX_LIVE_IFRAMES = 16;
/** How far past the viewport cards start mounting previews… */
const NEAR_MARGIN = "600px 0px";
/** …and how far they keep them, so scrolling back doesn't re-render. */
const KEEP_MARGIN = "2400px 0px";
/** Preview mounts per animation frame. */
const MOUNTS_PER_FRAME = 2;

function fileUrl(pluginId: string, route: "file" | "preview", item: LibraryItemWire, extra = ""): string {
  return `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/${route}?id=${encodeURIComponent(item.id)}&v=${item.modifiedAtMs}${extra}`;
}

// ---------------------------------------------------------------------------
// Visibility: one IntersectionObserver per scroll root and margin.

type VisibilityListener = (visible: boolean) => void;
const observers = new Map<string, { observer: IntersectionObserver; listeners: Map<Element, VisibilityListener> }>();
const rootIds = new WeakMap<Element, number>();
let nextRootId = 1;

function scrollRoot(element: Element): Element | null {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

function observe(element: Element, root: Element | null, margin: string, listener: VisibilityListener): () => void {
  let rootId = 0;
  if (root !== null) {
    rootId = rootIds.get(root) ?? nextRootId++;
    rootIds.set(root, rootId);
  }
  const key = `${rootId}|${margin}`;
  let entry = observers.get(key);
  if (entry === undefined) {
    const listeners = new Map<Element, VisibilityListener>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) listeners.get(record.target)?.(record.isIntersecting);
      },
      { root, rootMargin: margin },
    );
    entry = { observer, listeners };
    observers.set(key, entry);
  }
  entry.listeners.set(element, listener);
  entry.observer.observe(element);
  const current = entry;
  return () => {
    current.observer.unobserve(element);
    current.listeners.delete(element);
    if (current.listeners.size === 0) {
      current.observer.disconnect();
      observers.delete(key);
    }
  };
}

/** Whether the element is on screen, near it, and within keeping distance. */
function useCardVisibility<T extends Element>(): [React.RefObject<T | null>, { onScreen: boolean; near: boolean; keep: boolean }] {
  const ref = useRef<T>(null);
  const [onScreen, setOnScreen] = useState(false);
  const [near, setNear] = useState(false);
  const [keep, setKeep] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const root = scrollRoot(element);
    const stops = [
      observe(element, root, "0px", setOnScreen),
      observe(element, root, NEAR_MARGIN, setNear),
      observe(element, root, KEEP_MARGIN, setKeep),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, []);
  return [ref, { onScreen, near, keep }];
}

// ---------------------------------------------------------------------------
// Mount queue: previews mount a couple per frame, on-screen cards first.

interface MountRequest {
  onScreen: () => boolean;
  order: number;
  run: () => void;
}
const mountQueue = new Set<MountRequest>();
let mountOrder = 0;
let mountFrame: number | null = null;

function drainMounts() {
  mountFrame = null;
  const ranked = [...mountQueue].sort(
    (left, right) => Number(right.onScreen()) - Number(left.onScreen()) || left.order - right.order,
  );
  for (const request of ranked.slice(0, MOUNTS_PER_FRAME)) {
    mountQueue.delete(request);
    request.run();
  }
  if (mountQueue.size > 0) mountFrame = requestAnimationFrame(drainMounts);
}

function queueMount(onScreen: () => boolean, run: () => void): () => void {
  const request: MountRequest = { onScreen, order: mountOrder++, run };
  mountQueue.add(request);
  if (mountFrame === null) mountFrame = requestAnimationFrame(drainMounts);
  return () => {
    mountQueue.delete(request);
  };
}

/** True once the card was near the viewport and got its turn; false once it's far. */
function usePreviewMounted(near: boolean, keep: boolean, onScreen: boolean): boolean {
  const [mounted, setMounted] = useState(false);
  const onScreenRef = useRef(onScreen);
  onScreenRef.current = onScreen;
  useEffect(() => {
    if (!keep) setMounted(false);
  }, [keep]);
  useEffect(() => {
    if (!near || mounted) return;
    return queueMount(
      () => onScreenRef.current,
      () => setMounted(true),
    );
  }, [near, mounted]);
  return mounted;
}

// ---------------------------------------------------------------------------
// Iframe slots: cards on screen ask first, cards in the margin after.

type SlotRequest = { onScreen: boolean; order: number };
const slotRequests = new Map<symbol, SlotRequest>();
let slotGranted = new Set<symbol>();
const slotListeners = new Set<() => void>();
let slotOrder = 0;
let slotFlush = false;

function reassignSlots() {
  if (slotFlush) return;
  slotFlush = true;
  queueMicrotask(() => {
    slotFlush = false;
    const ranked = [...slotRequests.entries()].sort(
      ([, left], [, right]) => Number(right.onScreen) - Number(left.onScreen) || left.order - right.order,
    );
    // Ties go to the earlier request, so a loaded page isn't torn down for a
    // newcomer of the same priority.
    const next = new Set(ranked.slice(0, MAX_LIVE_IFRAMES).map(([token]) => token));
    slotGranted = next;
    for (const listener of slotListeners) listener();
  });
}

function subscribeSlots(listener: () => void) {
  slotListeners.add(listener);
  return () => slotListeners.delete(listener);
}

function useIframeSlot(wanted: boolean, onScreen: boolean): boolean {
  const token = useRef<symbol>(null);
  if (token.current === null) token.current = Symbol("iframe-slot");
  const id = token.current;
  useEffect(() => {
    if (!wanted) return;
    const existing = slotRequests.get(id);
    slotRequests.set(id, { onScreen, order: existing?.order ?? slotOrder++ });
    reassignSlots();
  }, [id, wanted, onScreen]);
  useEffect(() => {
    if (wanted) return;
    if (slotRequests.delete(id)) reassignSlots();
  }, [id, wanted]);
  useEffect(
    () => () => {
      if (slotRequests.delete(id)) reassignSlots();
    },
    [id],
  );
  return useSyncExternalStore(subscribeSlots, () => slotGranted.has(id));
}

// ---------------------------------------------------------------------------
// Preview data: fetched once per file version, kept for the session.

const PREVIEW_CACHE_MAX = 600;
const previewCache = new Map<string, ItemPreview | Promise<ItemPreview>>();

function loadPreview(url: string): ItemPreview | Promise<ItemPreview> {
  const cached = previewCache.get(url);
  if (cached !== undefined) {
    previewCache.delete(url);
    previewCache.set(url, cached);
    return cached;
  }
  const pending = fetch(url, { credentials: "include" })
    .then((response) => (response.ok ? (response.json() as Promise<ItemPreview>) : ({ kind: "empty" } as const)))
    .catch(() => ({ kind: "empty" }) as const)
    .then((preview: ItemPreview) => {
      previewCache.set(url, preview);
      return preview;
    });
  previewCache.set(url, pending);
  while (previewCache.size > PREVIEW_CACHE_MAX) {
    const oldest = previewCache.keys().next().value;
    if (oldest === undefined) break;
    previewCache.delete(oldest);
  }
  return pending;
}

function usePreview(url: string | null): ItemPreview | null {
  const [state, setState] = useState<{ url: string; preview: ItemPreview } | null>(() => {
    if (url === null) return null;
    const cached = previewCache.get(url);
    return cached !== undefined && !(cached instanceof Promise) ? { url, preview: cached } : null;
  });
  useEffect(() => {
    if (url === null) return;
    const result = loadPreview(url);
    if (!(result instanceof Promise)) {
      setState({ url, preview: result });
      return;
    }
    let cancelled = false;
    void result.then((preview) => {
      if (!cancelled) setState({ url, preview });
    });
    return () => {
      cancelled = true;
    };
  }, [url]);
  return state !== null && state.url === url ? state.preview : null;
}

// ---------------------------------------------------------------------------
// Scaled content: lay out at a fixed width, scale to the card (origin top-left).

function ScaledContent({ width, height, children }: { width: number; height: number; children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = outer.current;
    const content = inner.current;
    if (container === null || content === null) return;
    // The first ResizeObserver callback brings the size; reading clientWidth
    // here would force a layout for every card that mounts.
    const apply = (cardWidth: number) => {
      content.style.transform = `scale(${cardWidth / width})`;
      content.style.visibility = "visible";
    };
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) apply(entry.contentRect.width);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [width]);
  return (
    <div ref={outer} className="pointer-events-none absolute inset-0 overflow-hidden [content-visibility:auto]">
      <div ref={inner} className="origin-top-left" style={{ width, height, visibility: "hidden" }}>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Per-kind previews.

// bb's chat Markdown classes (apps/app/src/components/ui/markdown-preview.tsx),
// minus everything interactive: a card preview is a picture of the page.
const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => <h1 className="mb-2 mt-4 text-lg font-semibold text-foreground first:mt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="mb-2 mt-4 text-base font-semibold text-foreground first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="mb-2 mt-3 text-sm font-semibold text-foreground first:mt-0">{children}</h3>,
  h4: ({ children }) => <h4 className="mb-1 mt-3 text-sm font-medium text-foreground first:mt-0">{children}</h4>,
  h5: ({ children }) => (
    <h5 className="mb-1 mt-2 text-sm font-semibold uppercase text-muted-foreground first:mt-0">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="mb-1 mt-2 text-xs font-semibold uppercase text-muted-foreground first:mt-0">{children}</h6>
  ),
  p: ({ children }) => <p className="mb-2 text-foreground last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="mb-2 list-disc pl-5 text-foreground">{children}</ul>,
  ol: ({ children }) => <ol className="mb-2 list-decimal pl-5 text-foreground">{children}</ol>,
  li: ({ children }) => <li className="mb-1 text-foreground">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-surface-selected-border pl-3 text-muted-foreground">{children}</blockquote>
  ),
  a: ({ children }) => <span className="text-link underline-offset-2">{children}</span>,
  pre: ({ children }) => (
    <pre className="my-2 overflow-hidden whitespace-pre rounded-md border border-border bg-surface-recessed px-3 py-2 font-mono text-xs [&_code]:bg-transparent [&_code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children }) => <code className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs">{children}</code>,
  table: ({ children }) => <table className="my-2 border border-border">{children}</table>,
  thead: ({ children }) => <thead className="bg-surface-recessed">{children}</thead>,
  th: ({ children }) => <th className="border border-border px-2 py-1 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="border border-border px-2 py-1">{children}</td>,
  hr: () => <hr className="my-4 border-t border-border" />,
  // Relative image paths can't resolve here; remote ones would cost a fetch per card.
  img: () => null,
  input: ({ checked }) => (
    <input type="checkbox" checked={checked === true} readOnly tabIndex={-1} className="mr-1.5 align-[-0.1em]" />
  ),
};

const REMARK_PLUGINS = [remarkGfm];

const MarkdownPreview = memo(function MarkdownPreview({ preview }: { preview: ItemPreview | null }) {
  if (preview === null || preview.kind !== "markdown") return null;
  return (
    <ScaledContent width={MARKDOWN_CONTENT_WIDTH} height={(MARKDOWN_CONTENT_WIDTH * 2) / 3}>
      <div className="px-10 py-8 text-sm leading-relaxed text-foreground">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS} skipHtml>
          {preview.text}
        </ReactMarkdown>
      </div>
    </ScaledContent>
  );
});

/** The six JSON Canvas presets on bb's theme tokens, as in the JSON Canvas plugin. */
const CANVAS_PRESETS: Record<string, string> = {
  "1": "var(--destructive, #e93147)",
  "2": "var(--warning, #e98d31)",
  "3": "var(--attention, #e9d731)",
  "4": "var(--success, #49bf47)",
  "5": "var(--timeline-accent, #49b7f1)",
  "6": "var(--pr-merged, #9549f1)",
};

function canvasColor(color: string | null): string | null {
  if (color === null) return null;
  const preset = CANVAS_PRESETS[color];
  if (preset !== undefined) return preset;
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu.test(color) ? color : null;
}

function edgePath(edge: CanvasPreviewEdge): string {
  const reach = Math.max(40, Math.hypot(edge.x2 - edge.x1, edge.y2 - edge.y1) / 3);
  const pull = (side: CanvasSide): [number, number] =>
    side === "top" ? [0, -reach] : side === "bottom" ? [0, reach] : side === "left" ? [-reach, 0] : [reach, 0];
  const [c1x, c1y] = pull(edge.side1);
  const [c2x, c2y] = pull(edge.side2);
  return `M${edge.x1},${edge.y1} C${edge.x1 + c1x},${edge.y1 + c1y} ${edge.x2 + c2x},${edge.y2 + c2y} ${edge.x2},${edge.y2}`;
}

function CanvasNodeRect({ node, unit, showLabel }: { node: CanvasPreviewNode; unit: number; showLabel: boolean }) {
  // Text no smaller than the canvas's own, enlarged on wide canvases so it
  // still reads as text on the card.
  const fontSize = Math.max(node.type === "group" ? 18 : 15, 8 * unit);
  const pad = fontSize * 0.7;
  const color = canvasColor(node.color);
  const group = node.type === "group";
  const stroke = color === null ? "var(--border)" : `color-mix(in oklab, ${color} 75%, transparent)`;
  const fill = group
    ? color === null
      ? "transparent"
      : `color-mix(in oklab, ${color} 7%, transparent)`
    : color === null
      ? "var(--card)"
      : `color-mix(in oklab, ${color} 9%, var(--card))`;
  return (
    <>
      <rect
        x={node.x}
        y={node.y}
        width={node.w}
        height={node.h}
        rx={Math.min(8 * unit, node.w / 4, node.h / 4)}
        fill={fill}
        stroke={stroke}
        strokeWidth={1.5 * unit}
        strokeDasharray={group ? `${4 * unit} ${3 * unit}` : undefined}
      />
      {showLabel && node.label !== null ? (
        <foreignObject
          x={group ? node.x : node.x + pad}
          y={group ? node.y - fontSize * 1.6 : node.y + pad * 0.7}
          width={group ? node.w : Math.max(0, node.w - pad * 2)}
          height={group ? fontSize * 1.6 : Math.max(0, node.h - pad * 1.4)}
        >
          <div
            className={cn(
              "overflow-hidden",
              group ? "truncate font-medium text-muted-foreground" : "text-foreground/80",
              !group && node.w < fontSize * 8 && "truncate",
            )}
            style={{ fontSize, lineHeight: 1.4, maxHeight: "100%" }}
          >
            {node.label}
          </div>
        </foreignObject>
      ) : null}
    </>
  );
}

function CanvasPreviewView({ preview }: { preview: ItemPreview | null }) {
  if (preview === null || preview.kind !== "canvas") return null;
  const { bounds, nodes, edges } = preview;
  // Pad and fit the drawing to 3:2, so strokes and text stay a fixed size
  // relative to the card whatever the canvas's extent.
  const pad = Math.max(bounds.w, bounds.h * 1.5) * 0.08 + 20;
  let w = bounds.w + pad * 2;
  let h = bounds.h + pad * 2;
  if (w / h > 1.5) h = w / 1.5;
  else w = h * 1.5;
  const x = bounds.x + bounds.w / 2 - w / 2;
  const y = bounds.y + bounds.h / 2 - h / 2;
  // Strokes scale with the drawing so they stay hairlines on the card; text
  // keeps the canvas's own size, so it reads as it would zoomed out.
  const unit = w / 300;
  const showLabels = nodes.length <= 80 && w <= 2400;
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full bg-surface-recessed"
      viewBox={`${x} ${y} ${w} ${h}`}
      preserveAspectRatio="xMidYMid meet"
    >
      {edges.map((edge, index) => {
        const color = canvasColor(edge.color);
        return (
          <path
            key={index}
            d={edgePath(edge)}
            fill="none"
            stroke={color ?? "var(--muted-foreground)"}
            strokeOpacity={color === null ? 0.45 : 0.8}
            strokeWidth={1.25 * unit}
          />
        );
      })}
      {nodes.map((node, index) => (
        <CanvasNodeRect key={index} node={node} unit={unit} showLabel={showLabels} />
      ))}
    </svg>
  );
}

function HtmlPreview({ item, onScreen, near }: { item: LibraryItemWire; onScreen: boolean; near: boolean }) {
  const pluginId = usePluginId();
  // Pages are the costliest preview: ask for a slot only once the card is on
  // screen, and hold it while the card stays near.
  const [wanted, setWanted] = useState(false);
  useEffect(() => {
    if (onScreen) setWanted(true);
    else if (!near) setWanted(false);
  }, [onScreen, near]);
  const granted = useIframeSlot(wanted, onScreen);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!granted) setLoaded(false);
  }, [granted]);
  if (!granted) return null;
  return (
    <ScaledContent width={HTML_CONTENT_WIDTH} height={(HTML_CONTENT_WIDTH * 2) / 3}>
      <iframe
        title={item.title}
        src={fileUrl(pluginId, "file", item)}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        tabIndex={-1}
        aria-hidden
        onLoad={() => setLoaded(true)}
        className={cn("size-full border-0 bg-white transition-opacity duration-200", loaded ? "opacity-100" : "opacity-0")}
        style={{ colorScheme: "light" }}
      />
    </ScaledContent>
  );
}

function ImagePreview({ item }: { item: LibraryItemWire }) {
  const pluginId = usePluginId();
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <img
      src={fileUrl(pluginId, "file", item, "&thumb=1")}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
      className="pointer-events-none absolute inset-0 size-full object-cover"
    />
  );
}

function CardPreview({
  item,
  mounted,
  near,
  onScreen,
}: {
  item: LibraryItemWire;
  mounted: boolean;
  near: boolean;
  onScreen: boolean;
}) {
  const pluginId = usePluginId();
  const wantsData = mounted && item.sizeBytes > 0 && (item.kind === "markdown" || item.kind === "canvas");
  const preview = usePreview(wantsData ? fileUrl(pluginId, "preview", item) : null);
  if (!mounted || item.sizeBytes === 0) return null;
  switch (item.kind) {
    case "image":
      return <ImagePreview item={item} />;
    case "markdown":
      return <MarkdownPreview preview={preview} />;
    case "canvas":
      return <CanvasPreviewView preview={preview} />;
    case "html":
      return <HtmlPreview item={item} near={near} onScreen={onScreen} />;
  }
}

// ---------------------------------------------------------------------------
// The card.

/** "notes" + ".canvas" when the title is just the file name; the title alone otherwise. */
function cardTitle(item: LibraryItemWire): { name: string; ext: string } {
  const fileName = item.path.slice(item.path.lastIndexOf("/") + 1);
  const ext = extensionOf(fileName);
  if (item.kind === "markdown" || ext === "") return { name: item.title, ext: "" };
  const stem = fileName.slice(0, fileName.length - ext.length - 1);
  if (item.title === fileName || item.title === stem) return { name: stem, ext: `.${ext}` };
  return { name: item.title, ext: "" };
}

export const LibraryGridCard = memo(function LibraryGridCard({
  item,
  tooltip,
  onOpen,
  menu,
}: {
  item: LibraryItemWire;
  /** Hover text: where it's from, when, how big. */
  tooltip: string;
  onOpen: () => void;
  menu: ReactNode;
}) {
  const [ref, { onScreen, near, keep }] = useCardVisibility<HTMLDivElement>();
  const mounted = usePreviewMounted(near, keep, onScreen);
  const { name, ext } = cardTitle(item);
  // Docs fade into the card; pages and pictures run to the edge.
  const fades = item.kind === "markdown";
  return (
    <div data-library-card className="group relative min-w-0">
      <div
        ref={ref}
        className={cn(
          "relative aspect-[3/2] overflow-hidden rounded-xl bg-background shadow-sm ring-1 ring-border/50 transition-[transform,box-shadow] duration-150 ease-out",
          "group-hover:scale-[1.03] group-hover:shadow-md group-has-[[data-state=open]]:scale-[1.03] group-has-[[data-state=open]]:shadow-md",
          item.openTarget === null && "opacity-60",
        )}
      >
        <CardPreview item={item} mounted={mounted} near={near} onScreen={onScreen} />
        {fades ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background to-transparent" />
        ) : null}
        <button
          type="button"
          aria-label={`Open ${item.title}`}
          title={tooltip}
          onClick={onOpen}
          className="absolute inset-0 z-[1] cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
        <div className="absolute right-1.5 top-1.5 z-[2] rounded-md bg-background/85 opacity-0 shadow-xs backdrop-blur-sm transition-opacity group-hover:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
          {menu}
        </div>
      </div>
      <button
        type="button"
        tabIndex={-1}
        title={tooltip}
        onClick={onOpen}
        className="mt-1.5 block w-full min-w-0 cursor-pointer truncate text-left text-sm font-medium text-foreground"
      >
        {name}
        {ext === "" ? null : <span className="text-muted-foreground">{ext}</span>}
      </button>
    </div>
  );
});
