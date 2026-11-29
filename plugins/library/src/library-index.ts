// The in-memory library: every source's items, joined with thread metadata,
// rebuilt on demand and kept live while someone is watching.
import type { LibraryItemWire, LibraryStatus } from "../contract";
import type { LibrarySource, SourceItem } from "./source";

export interface ThreadInfo {
  title: string | null;
  projectId: string | null;
  projectName: string | null;
  deleted: boolean;
}

export function itemId(sourceId: string, relPath: string): string {
  return `${sourceId}:${relPath}`;
}

export function folderOf(source: Pick<LibrarySource, "kind" | "description">, item: Pick<SourceItem, "path" | "owner">): string {
  const slash = item.path.lastIndexOf("/");
  let dir = slash === -1 ? "" : item.path.slice(0, slash);
  if (source.kind === "threads" && item.owner?.kind === "thread") {
    dir = dir === item.owner.threadId ? "" : dir.slice(item.owner.threadId.length + 1);
    return dir;
  }
  if (source.kind === "vault") return dir === "" ? source.description : `${source.description}/${dir}`;
  return dir;
}

export function toWire(
  source: Pick<LibrarySource, "id" | "label" | "kind" | "description">,
  item: SourceItem,
  threadInfo: (threadId: string) => ThreadInfo | undefined,
): LibraryItemWire {
  let owner: LibraryItemWire["owner"] = null;
  if (item.owner?.kind === "thread") {
    const info = threadInfo(item.owner.threadId);
    owner = {
      kind: "thread",
      threadId: item.owner.threadId,
      title: info?.title ?? null,
      projectId: info?.projectId ?? null,
      projectName: info?.projectName ?? null,
      deleted: info?.deleted ?? false,
    };
  } else if (item.owner?.kind === "user") {
    owner = { kind: "user", id: item.owner.id, name: item.owner.name };
  }
  return {
    id: itemId(source.id, item.path),
    sourceId: source.id,
    sourceLabel: source.label,
    path: item.path,
    folder: folderOf(source, item),
    kind: item.kind,
    title: item.title,
    preview: item.preview,
    lines: item.lines,
    sizeBytes: item.sizeBytes,
    modifiedAtMs: item.modifiedAtMs,
    owner,
    openTarget: item.openTarget,
  };
}

interface SourceState {
  source: LibrarySource;
  items: SourceItem[];
}

export class LibraryIndex {
  private sources = new Map<string, SourceState>();
  private threadInfo = new Map<string, ThreadInfo>();
  private wireCache: LibraryItemWire[] | null = null;
  private byId: Map<string, { source: LibrarySource; item: SourceItem }> | null = null;
  private building: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private watchers = new Map<string, () => void>();
  private watchRefs = 0;
  private unwatchedSince: number | null = null;
  private status: LibraryStatus = {
    phase: "idle",
    lastScanMs: null,
    lastScanAt: null,
    itemCount: 0,
    error: null,
    watching: false,
  };

  constructor(private readonly log: (message: string) => void = () => undefined) {}

  /** Replace the source set (e.g. after the vault setting changed). */
  setSources(sources: readonly LibrarySource[]): void {
    const next = new Map<string, SourceState>();
    for (const source of sources) {
      const existing = this.sources.get(source.id);
      next.set(source.id, existing?.source === source ? existing : { source, items: [] });
    }
    for (const [id, state] of this.sources) {
      if (next.get(id)?.source !== state.source) {
        this.watchers.get(id)?.();
        this.watchers.delete(id);
        state.source.dispose?.();
      }
    }
    this.sources = next;
    this.building = null;
    this.invalidate();
    if (this.watchRefs > 0) this.startWatchers();
  }

  listSources(): LibrarySource[] {
    return [...this.sources.values()].map((state) => state.source);
  }

  getStatus(): LibraryStatus {
    return { ...this.status, watching: this.watchers.size > 0 };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private invalidate(): void {
    this.wireCache = null;
    this.byId = null;
  }

  private emit(): void {
    this.invalidate();
    for (const listener of this.listeners) listener();
  }

  /** Build (once) or wait for the in-flight build. */
  ensureBuilt(): Promise<void> {
    if (this.building === null) this.building = this.build(false);
    return this.building;
  }

  rebuild(): Promise<void> {
    this.building = this.build(true);
    return this.building;
  }

  private async build(force: boolean): Promise<void> {
    const started = performance.now();
    this.status = { ...this.status, phase: "scanning", error: null };
    try {
      await Promise.all(
        [...this.sources.values()].map(async (state) => {
          const source = state.source;
          if (force && "rescan" in source && typeof source.rescan === "function") {
            await (source.rescan as () => Promise<void>)();
          }
          try {
            const result = await source.list({});
            state.items = result.items;
          } catch (error) {
            this.log(`library: listing ${source.id} failed: ${String(error)}`);
            state.items = [];
          }
        }),
      );
      const elapsed = Math.round(performance.now() - started);
      this.invalidate();
      this.status = {
        ...this.status,
        phase: "ready",
        lastScanMs: elapsed,
        lastScanAt: Date.now(),
        itemCount: this.items().length,
      };
      this.log(`library: indexed ${this.status.itemCount} items from ${this.sources.size} sources in ${elapsed}ms`);
      this.emit();
    } catch (error) {
      this.status = { ...this.status, phase: "error", error: String(error) };
      throw error;
    }
  }

  setThreadInfo(info: ReadonlyMap<string, ThreadInfo>): void {
    this.threadInfo = new Map(info);
    this.emit();
  }

  threadIds(): string[] {
    const ids = new Set<string>();
    for (const state of this.sources.values()) {
      for (const item of state.items) if (item.owner?.kind === "thread") ids.add(item.owner.threadId);
    }
    return [...ids];
  }

  knownThreadIds(): ReadonlySet<string> {
    return new Set(this.threadInfo.keys());
  }

  items(): LibraryItemWire[] {
    if (this.wireCache === null) {
      const lookup = (threadId: string) => this.threadInfo.get(threadId);
      const out: LibraryItemWire[] = [];
      for (const state of this.sources.values()) {
        for (const item of state.items) out.push(toWire(state.source, item, lookup));
      }
      this.wireCache = out;
    }
    return this.wireCache;
  }

  get(id: string): { source: LibrarySource; item: SourceItem } | undefined {
    if (this.byId === null) {
      const map = new Map<string, { source: LibrarySource; item: SourceItem }>();
      for (const state of this.sources.values()) {
        for (const item of state.items) map.set(itemId(state.source.id, item.path), { source: state.source, item });
      }
      this.byId = map;
    }
    return this.byId.get(id);
  }

  wire(id: string): LibraryItemWire | undefined {
    const found = this.get(id);
    if (found === undefined) return undefined;
    return toWire(found.source, found.item, (threadId) => this.threadInfo.get(threadId));
  }

  /** Keep sources watched until `signal` aborts (ref-counted across readers). */
  retainWatch(signal: AbortSignal): void {
    if (signal.aborted) return;
    this.watchRefs += 1;
    if (this.watchRefs === 1) {
      this.startWatchers();
      // Nothing watched the disk in between: catch up with one re-walk
      // (cheap when warm; unchanged files keep their cached titles).
      if (this.unwatchedSince !== null && this.status.phase === "ready") {
        this.unwatchedSince = null;
        void this.rebuild().catch(() => undefined);
      }
    }
    signal.addEventListener(
      "abort",
      () => {
        this.watchRefs -= 1;
        if (this.watchRefs === 0) this.stopWatchers();
      },
      { once: true },
    );
  }

  private startWatchers(): void {
    for (const state of this.sources.values()) {
      if (this.watchers.has(state.source.id) || !state.source.capabilities.watch) continue;
      const stop = state.source.watch(() => {
        void state.source.list({}).then((result) => {
          state.items = result.items;
          this.status = { ...this.status, itemCount: this.items().length };
          this.emit();
        });
      });
      this.watchers.set(state.source.id, stop);
    }
  }

  private stopWatchers(): void {
    if (this.watchers.size > 0) this.unwatchedSince = Date.now();
    for (const stop of this.watchers.values()) stop();
    this.watchers.clear();
  }

  dispose(): void {
    this.stopWatchers();
    for (const state of this.sources.values()) state.source.dispose?.();
    this.listeners.clear();
  }
}
