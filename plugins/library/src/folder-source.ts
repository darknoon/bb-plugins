// A LibrarySource backed by one local folder: walk + fs.watch(recursive).
//
// Thread storage and vaults both use this; they differ only in walk options and
// in how a relative path maps to an owner and an open target.
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { kindForName, type ItemKind } from "./kinds";
import { baseName, metaFromHead, readHead, type ItemMeta } from "./meta";
import type {
  ItemOwner,
  LibrarySource,
  LiveFileTarget,
  SourceCapabilities,
  SourceChange,
  SourceItem,
} from "./source";
import {
  REPO_MARKERS,
  isPathExcluded,
  toPosix,
  walkFolder,
  type WalkEntry,
  type WalkOptions,
} from "./walk";

export interface FolderMapping {
  /** Null drops the file (e.g. thread storage files outside a thread folder). */
  owner(relPath: string): ItemOwner | null | undefined;
  openTarget(relPath: string, absolutePath: string): LiveFileTarget | null;
}

export interface FolderSourceOptions {
  id: string;
  label: string;
  kind: "threads" | "vault";
  description: string;
  root: string;
  hostId: () => string | null;
  walk: Omit<WalkOptions, "signal">;
  capabilities?: Partial<SourceCapabilities>;
  /** Returns undefined to drop the path. */
  mapping: FolderMapping;
  debounceMs?: number;
  log?: (message: string) => void;
}

const META_READ_CONCURRENCY = 16;

interface CachedMeta {
  sizeBytes: number;
  modifiedAtMs: number;
  meta: ItemMeta;
}

async function mapLimit<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item !== undefined) await run(item);
    }
  });
  await Promise.all(workers);
}

export class FolderSource implements LibrarySource {
  readonly id: string;
  readonly label: string;
  readonly kind: "threads" | "vault";
  readonly description: string;
  readonly capabilities: SourceCapabilities;
  readonly root: string;
  private readonly options: FolderSourceOptions;
  private items = new Map<string, SourceItem>();
  private metaCache = new Map<string, CachedMeta>();
  private repoDirs = new Set<string>();
  private scanned: Promise<void> | null = null;
  lastScan: { elapsedMs: number; dirCount: number; fileCount: number; truncated: boolean; at: number } | null = null;

  constructor(options: FolderSourceOptions) {
    this.options = options;
    this.id = options.id;
    this.label = options.label;
    this.kind = options.kind;
    this.description = options.description;
    this.root = options.root;
    this.capabilities = {
      write: false,
      watch: true,
      assets: false,
      live: "none",
      linkStyle: "relative",
      ...options.capabilities,
    };
  }

  rootFor(): { hostId: string | null; rootPath: string } {
    return { hostId: this.options.hostId(), rootPath: this.root };
  }

  async list(options: { signal?: AbortSignal } = {}): Promise<{ items: SourceItem[]; complete: boolean }> {
    if (this.scanned === null) {
      this.scanned = this.scan(options.signal).catch((error: unknown) => {
        this.scanned = null;
        throw error;
      });
    }
    await this.scanned;
    return { items: [...this.items.values()], complete: !(this.lastScan?.truncated ?? false) };
  }

  /** Re-walk from scratch (keeps the meta cache, so unchanged files aren't re-read). */
  rescan(signal?: AbortSignal): Promise<void> {
    this.scanned = this.scan(signal);
    return this.scanned;
  }

  private async scan(signal?: AbortSignal): Promise<void> {
    const result = await walkFolder(this.root, { ...this.options.walk, signal });
    const next = new Map<string, SourceItem>();
    const accepted: WalkEntry[] = [];
    for (const entry of result.entries) {
      if (this.options.mapping.owner(entry.path) === undefined) continue;
      accepted.push(entry);
    }
    await mapLimit(accepted, META_READ_CONCURRENCY, async (entry) => {
      const item = await this.buildItem(entry);
      if (item !== null) next.set(entry.path, item);
    });
    this.items = next;
    this.repoDirs = new Set(result.repoDirs);
    for (const key of this.metaCache.keys()) if (!next.has(key)) this.metaCache.delete(key);
    this.lastScan = {
      elapsedMs: result.elapsedMs,
      dirCount: result.dirCount,
      fileCount: next.size,
      truncated: result.truncated,
      at: Date.now(),
    };
  }

  private async metaFor(entry: WalkEntry, absolutePath: string): Promise<ItemMeta> {
    const cached = this.metaCache.get(entry.path);
    if (cached !== undefined && cached.sizeBytes === entry.sizeBytes && cached.modifiedAtMs === entry.modifiedAtMs) {
      return cached.meta;
    }
    const name = baseName(entry.path);
    let meta: ItemMeta;
    if (entry.kind === "image") {
      meta = metaFromHead("image", "", name);
    } else {
      let head = "";
      try {
        head = await readHead(absolutePath);
      } catch {
        // Unreadable: fall back to the file name.
      }
      meta = metaFromHead(entry.kind, head, name);
    }
    this.metaCache.set(entry.path, { sizeBytes: entry.sizeBytes, modifiedAtMs: entry.modifiedAtMs, meta });
    return meta;
  }

  private async buildItem(entry: WalkEntry): Promise<SourceItem | null> {
    const owner = this.options.mapping.owner(entry.path);
    if (owner === undefined) return null;
    const absolutePath = path.join(this.root, entry.path);
    const meta = await this.metaFor(entry, absolutePath);
    return {
      path: entry.path,
      kind: entry.kind,
      title: meta.title,
      preview: meta.preview,
      lines: meta.lines,
      sizeBytes: entry.sizeBytes,
      modifiedAtMs: entry.modifiedAtMs,
      owner,
      openTarget: this.options.mapping.openTarget(entry.path, absolutePath),
      localPath: absolutePath,
    };
  }

  /** Is `relPath` inside a folder the walk skipped as a project checkout? */
  private inRepo(relPath: string): boolean {
    for (const repo of this.repoDirs) {
      if (repo === "" || relPath === repo || relPath.startsWith(`${repo}/`)) return true;
    }
    return false;
  }

  private depthOf(relPath: string): number {
    return relPath === "" ? 0 : relPath.split("/").length;
  }

  private removePrefix(prefix: string): boolean {
    let changed = false;
    for (const key of [...this.items.keys()]) {
      if (key === prefix || key.startsWith(`${prefix}/`)) {
        this.items.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Re-stat the changed paths and fold them into the item list. Returns true
   * when anything visible changed.
   */
  async applyChanges(relPaths: readonly string[]): Promise<boolean> {
    let changed = false;
    const unique = [...new Set(relPaths)];
    for (const rel of unique) {
      if (rel === "" || rel.startsWith("../")) continue;
      const name = baseName(rel);
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      // A project marker appeared: the folder is now a checkout; drop its items.
      if (REPO_MARKERS.has(name)) {
        if (
          this.depthOf(parent) < this.options.walk.minRepoDepth ||
          (parent !== "" && isPathExcluded(`${parent}/_`, this.options.walk.ignoredPaths)) ||
          this.inRepo(parent)
        ) {
          continue;
        }
        const exists = await stat(path.join(this.root, rel)).then(() => true, () => false);
        if (exists && !this.repoDirs.has(parent)) {
          this.repoDirs.add(parent);
          changed = this.removePrefix(parent) || changed;
        }
        continue;
      }
      if (isPathExcluded(rel, this.options.walk.ignoredPaths) || this.inRepo(rel)) continue;
      const kind: ItemKind | null = kindForName(name);
      const absolutePath = path.join(this.root, rel);
      const info = await stat(absolutePath).catch(() => null);
      if (info === null) {
        // Gone: a file, or a whole folder.
        if (this.items.delete(rel)) changed = true;
        else if (kind === null) changed = this.removePrefix(rel) || changed;
        this.metaCache.delete(rel);
        continue;
      }
      if (info.isDirectory()) {
        changed = (await this.walkSubtree(rel)) || changed;
        continue;
      }
      if (!info.isFile() || kind === null) continue;
      if (this.options.walk.skipRootFiles && !rel.includes("/")) continue;
      const item = await this.buildItem({
        path: rel,
        kind,
        sizeBytes: info.size,
        modifiedAtMs: Math.round(info.mtimeMs),
      });
      if (item === null) continue;
      const previous = this.items.get(rel);
      if (
        previous === undefined ||
        previous.modifiedAtMs !== item.modifiedAtMs ||
        previous.sizeBytes !== item.sizeBytes
      ) {
        this.items.set(rel, item);
        changed = true;
      }
    }
    return changed;
  }

  private async walkSubtree(rel: string): Promise<boolean> {
    const depth = this.depthOf(rel);
    if (depth > this.options.walk.maxDepth) return false;
    const result = await walkFolder(path.join(this.root, rel), {
      ...this.options.walk,
      minRepoDepth: Math.max(0, this.options.walk.minRepoDepth - depth),
      maxDepth: this.options.walk.maxDepth - depth,
      skipRootFiles: false,
    });
    let changed = false;
    for (const repo of result.repoDirs) {
      const full = repo === "" ? rel : `${rel}/${repo}`;
      this.repoDirs.add(full);
      changed = this.removePrefix(full) || changed;
    }
    for (const entry of result.entries) {
      const full = `${rel}/${entry.path}`;
      const previous = this.items.get(full);
      if (previous !== undefined && previous.modifiedAtMs === entry.modifiedAtMs && previous.sizeBytes === entry.sizeBytes) continue;
      const item = await this.buildItem({ ...entry, path: full });
      if (item === null) continue;
      this.items.set(full, item);
      changed = true;
    }
    return changed;
  }

  watch(onChange: (change: SourceChange) => void): () => void {
    const debounceMs = this.options.debounceMs ?? 150;
    let pending = new Set<string>();
    let rescan = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let disposed = false;
    const flush = async () => {
      timer = null;
      if (running || disposed) return;
      running = true;
      try {
        if (rescan) {
          rescan = false;
          pending = new Set();
          await this.rescan();
          if (!disposed) onChange({ rescan: true });
        } else {
          const batch = [...pending];
          pending = new Set();
          if (await this.applyChanges(batch)) {
            if (!disposed) onChange({ changed: batch });
          }
        }
      } catch (error) {
        this.options.log?.(`library: watch update failed for ${this.id}: ${String(error)}`);
      } finally {
        running = false;
        if (!disposed && (pending.size > 0 || rescan)) schedule();
      }
    };
    const schedule = () => {
      if (timer === null) timer = setTimeout(() => void flush(), debounceMs);
    };
    let watcher: FSWatcher;
    try {
      watcher = fsWatch(this.root, { recursive: true, persistent: false }, (_event, filename) => {
        if (filename === null) {
          rescan = true;
        } else {
          const rel = toPosix(String(filename));
          // Cheap pre-filter so build storms in checkouts don't queue work.
          if (REPO_MARKERS.has(baseName(rel)) || !isPathExcluded(rel, this.options.walk.ignoredPaths)) {
            pending.add(rel);
          } else {
            return;
          }
        }
        schedule();
      });
    } catch (error) {
      this.options.log?.(`library: cannot watch ${this.root}: ${String(error)}`);
      return () => undefined;
    }
    watcher.on("error", () => {
      rescan = true;
      schedule();
    });
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      watcher.close();
    };
  }

  /** Item by path, for the file route. */
  get(relPath: string): SourceItem | undefined {
    return this.items.get(relPath);
  }

  async readText(relPath: string): Promise<string> {
    return readFile(path.join(this.root, relPath), "utf8");
  }
}
