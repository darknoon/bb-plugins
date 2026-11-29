// Fast local folder walk for the library index.
//
// Thread storage mixes agent-written docs with whole repo clones (1M+ files on
// a busy host), so the walk prunes aggressively: dot-directories, build and
// dependency folders, and any folder that looks like a project root (it holds
// .git, package.json, Cargo.toml, ...). Only indexable files are stat'ed.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { kindForName, type ItemKind } from "./kinds";

/** Folder names never worth descending into. */
export const EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "venv",
  "__pycache__",
  "coverage",
  "vendor",
  "Pods",
  "DerivedData",
  "site-packages",
  "bower_components",
]);

/** A folder containing one of these is a project checkout, not a docs folder. */
export const REPO_MARKERS: ReadonlySet<string> = new Set([
  ".git",
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "Gemfile",
  "pom.xml",
  "build.gradle",
  "Package.swift",
]);

export interface WalkOptions {
  /**
   * Folders at this depth or deeper (root = 0) that hold a repo marker are
   * skipped. Infinity disables repo pruning.
   */
  minRepoDepth: number;
  /** Ignore files directly in the root. */
  skipRootFiles: boolean;
  maxDepth: number;
  /** Stop after this many indexable files; the result is marked truncated. */
  maxFiles: number;
  /** Extra relative folder paths (posix) to skip, e.g. Obsidian's ignore list. */
  ignoredPaths?: readonly string[];
  signal?: AbortSignal;
  concurrency?: number;
}

export interface WalkEntry {
  /** Posix path relative to the walk root. */
  path: string;
  kind: ItemKind;
  sizeBytes: number;
  modifiedAtMs: number;
}

export interface WalkResult {
  entries: WalkEntry[];
  dirCount: number;
  /** Relative paths of folders skipped as project checkouts. */
  repoDirs: string[];
  truncated: boolean;
  elapsedMs: number;
}

export function isExcludedDirName(name: string): boolean {
  return name.startsWith(".") || EXCLUDED_DIR_NAMES.has(name);
}

/** True when a file name (not a folder) should never be indexed. */
export function isIgnoredFileName(name: string): boolean {
  return name.startsWith(".") || name.startsWith("~$");
}

/**
 * Whether any folder segment of `relPath` (excluding the final file name) is
 * excluded by name or is under an ignored path. Used to filter watch events
 * without touching the disk.
 */
export function isPathExcluded(
  relPath: string,
  ignoredPaths: readonly string[] = [],
): boolean {
  const segments = relPath.split("/");
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (segment === undefined || isExcludedDirName(segment)) return true;
  }
  const last = segments[segments.length - 1] ?? "";
  if (isIgnoredFileName(last)) return true;
  return ignoredPaths.some(
    (ignored) => relPath === ignored || relPath.startsWith(`${ignored}/`),
  );
}

export function toPosix(relPath: string): string {
  return path.sep === "/" ? relPath : relPath.split(path.sep).join("/");
}

export async function walkFolder(
  root: string,
  options: WalkOptions,
): Promise<WalkResult> {
  const started = performance.now();
  const entries: WalkEntry[] = [];
  const repoDirs: string[] = [];
  const ignored = new Set(options.ignoredPaths ?? []);
  let dirCount = 0;
  let truncated = false;
  const queue: Array<{ rel: string; depth: number }> = [{ rel: "", depth: 0 }];
  const concurrency = Math.max(1, options.concurrency ?? 24);

  async function visit(rel: string, depth: number): Promise<void> {
    const absolute = rel === "" ? root : path.join(root, rel);
    let children;
    try {
      children = await readdir(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    dirCount += 1;
    if (
      depth >= options.minRepoDepth &&
      children.some((child) => REPO_MARKERS.has(child.name))
    ) {
      repoDirs.push(rel);
      return;
    }
    const stats: Promise<void>[] = [];
    for (const child of children) {
      const childRel = rel === "" ? child.name : `${rel}/${child.name}`;
      if (child.isDirectory()) {
        if (isExcludedDirName(child.name) || ignored.has(childRel)) continue;
        if (depth + 1 > options.maxDepth) continue;
        queue.push({ rel: childRel, depth: depth + 1 });
        continue;
      }
      if (!child.isFile()) continue;
      if (depth === 0 && options.skipRootFiles) continue;
      if (isIgnoredFileName(child.name)) continue;
      const kind = kindForName(child.name);
      if (kind === null) continue;
      if (entries.length + stats.length >= options.maxFiles) {
        truncated = true;
        break;
      }
      stats.push(
        stat(path.join(absolute, child.name)).then(
          (info) => {
            entries.push({
              path: childRel,
              kind,
              sizeBytes: info.size,
              modifiedAtMs: Math.round(info.mtimeMs),
            });
          },
          () => undefined,
        ),
      );
    }
    await Promise.all(stats);
  }

  const workers: Promise<void>[] = [];
  let active = 0;
  await new Promise<void>((resolve, reject) => {
    const pump = () => {
      if (options.signal?.aborted) {
        reject(options.signal.reason ?? new Error("aborted"));
        return;
      }
      while (active < concurrency && queue.length > 0 && !truncated) {
        const next = queue.pop();
        if (next === undefined) break;
        active += 1;
        workers.push(
          visit(next.rel, next.depth).then(
            () => {
              active -= 1;
              pump();
            },
            (error: unknown) => reject(error),
          ),
        );
      }
      if (active === 0 && (queue.length === 0 || truncated)) resolve();
    };
    pump();
  });
  if (entries.length > options.maxFiles) entries.length = options.maxFiles;
  return {
    entries,
    dirCount,
    repoDirs,
    truncated,
    elapsedMs: Math.round(performance.now() - started),
  };
}
