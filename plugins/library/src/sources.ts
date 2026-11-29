// The v1 sources: local thread storage, and local folder / Obsidian vaults.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FolderSource } from "./folder-source";
import type { ItemOwner } from "./source";

const THREAD_ID = /^thr_[a-z0-9]+$/u;

export const THREAD_WALK = {
  // Thread folders are depth 1; their project checkouts start at depth 2.
  minRepoDepth: 2,
  skipRootFiles: true,
  maxDepth: 14,
  maxFiles: 200_000,
} as const;

export const VAULT_WALK = {
  minRepoDepth: 1,
  skipRootFiles: false,
  maxDepth: 24,
  maxFiles: 50_000,
} as const;

/** Thread storage `<root>/<threadId>/<path>` → owner thread; other top-level folders are unowned. */
export function threadStorageOwner(relPath: string): ItemOwner | null | undefined {
  const slash = relPath.indexOf("/");
  if (slash <= 0) return undefined;
  const first = relPath.slice(0, slash);
  return THREAD_ID.test(first) ? { kind: "thread", threadId: first } : null;
}

export function createThreadStorageSource(options: {
  root: string;
  hostId: () => string | null;
  log?: (message: string) => void;
}): FolderSource {
  return new FolderSource({
    id: "threads",
    label: "Threads",
    kind: "threads",
    description: options.root,
    root: options.root,
    hostId: options.hostId,
    walk: THREAD_WALK,
    log: options.log,
    mapping: {
      owner: threadStorageOwner,
      openTarget(relPath, absolutePath) {
        const owner = threadStorageOwner(relPath);
        if (owner?.kind === "thread") {
          return { kind: "thread-storage", threadId: owner.threadId, path: relPath.slice(owner.threadId.length + 1) };
        }
        const hostId = options.hostId();
        return hostId === null ? null : { kind: "host", hostId, path: absolutePath };
      },
    },
  });
}

export interface VaultConfig {
  name: string;
  rootPath: string;
  kind: "obsidian" | "folder";
  /** Where we found it: "obsidian" app config, a ".obsidian" scan, bb "docs", or the plugin "setting". */
  origin: "obsidian" | "scan" | "docs" | "setting";
}

export function vaultSourceId(rootPath: string): string {
  return `vault-${createHash("sha256").update(rootPath).digest("hex").slice(0, 10)}`;
}

/** Obsidian's `userIgnoreFilters` (folder prefixes) from `.obsidian/app.json`. */
export function obsidianIgnoredPaths(rootPath: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(path.join(rootPath, ".obsidian", "app.json"), "utf8")) as {
      userIgnoreFilters?: unknown;
    };
    if (!Array.isArray(raw.userIgnoreFilters)) return [];
    return raw.userIgnoreFilters
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.replace(/^\/+|\/+$/gu, ""))
      .filter((value) => value !== "" && !value.includes("*"));
  } catch {
    return [];
  }
}

export function displayPath(absolutePath: string, home = os.homedir()): string {
  return absolutePath === home || absolutePath.startsWith(`${home}/`)
    ? `~${absolutePath.slice(home.length)}`
    : absolutePath;
}

export function createVaultSource(vault: VaultConfig, hostId: () => string | null, log?: (message: string) => void): FolderSource {
  const obsidian = vault.kind === "obsidian";
  return new FolderSource({
    id: vaultSourceId(vault.rootPath),
    label: vault.name,
    kind: "vault",
    description: displayPath(vault.rootPath),
    root: vault.rootPath,
    hostId,
    walk: { ...VAULT_WALK, ignoredPaths: obsidian ? obsidianIgnoredPaths(vault.rootPath) : [] },
    capabilities: { linkStyle: obsidian ? "obsidian" : "relative" },
    log,
    mapping: {
      owner: () => null,
      openTarget(_relPath, absolutePath) {
        const id = hostId();
        return id === null ? null : { kind: "host", hostId: id, path: absolutePath };
      },
    },
  });
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function canonical(candidate: string): string {
  try {
    return realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

/** Vaults Obsidian itself knows about (its app config lists every opened vault). */
export function obsidianConfigVaults(home = os.homedir()): string[] {
  const configs = [
    path.join(home, "Library", "Application Support", "obsidian", "obsidian.json"),
    path.join(home, ".config", "obsidian", "obsidian.json"),
  ];
  const roots: string[] = [];
  for (const config of configs) {
    try {
      const parsed = JSON.parse(readFileSync(config, "utf8")) as { vaults?: Record<string, { path?: unknown }> };
      for (const entry of Object.values(parsed.vaults ?? {})) {
        if (typeof entry.path === "string") roots.push(entry.path);
      }
    } catch {
      // No Obsidian install, or an unreadable config.
    }
  }
  return roots;
}

/** Cheap `.obsidian` probe of the usual vault homes, one level deep. */
export function scanForObsidianVaults(home = os.homedir()): string[] {
  const parents = [
    home,
    path.join(home, "Obsidian"),
    path.join(home, "Documents"),
    path.join(home, "Documents", "Obsidian"),
    path.join(home, "Library", "Mobile Documents", "iCloud~md~obsidian", "Documents"),
  ];
  const found: string[] = [];
  for (const parent of parents) {
    let children: string[];
    try {
      children = readdirSync(parent);
    } catch {
      continue;
    }
    for (const child of children) {
      if (child.startsWith(".")) continue;
      const candidate = path.join(parent, child);
      if (existsSync(path.join(candidate, ".obsidian")) && isDirectory(candidate)) found.push(candidate);
    }
  }
  return found;
}

export function parseVaultPathsSetting(value: string, home = os.homedir()): string[] {
  return value
    .split(/[\n,]/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => (entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry))
    .filter((entry) => path.isAbsolute(entry));
}

/**
 * Merge vault candidates, dropping duplicates (by real path), missing folders,
 * and folders nested inside another vault or inside thread storage.
 */
export function mergeVaults(candidates: readonly VaultConfig[], excludedRoots: readonly string[] = []): VaultConfig[] {
  const byRoot = new Map<string, VaultConfig>();
  for (const candidate of candidates) {
    if (!isDirectory(candidate.rootPath)) continue;
    const root = canonical(candidate.rootPath);
    if (byRoot.has(root)) continue;
    const kind = existsSync(path.join(root, ".obsidian")) ? "obsidian" : candidate.kind;
    byRoot.set(root, { ...candidate, rootPath: root, kind });
  }
  const excluded = excludedRoots.map(canonical);
  const inside = (child: string, parent: string) => child !== parent && child.startsWith(`${parent}/`);
  const allowed = [...byRoot.values()].filter(
    (vault) => !excluded.some((root) => vault.rootPath === root || inside(vault.rootPath, root) || inside(root, vault.rootPath)),
  );
  return allowed.filter((vault) => !allowed.some((other) => inside(vault.rootPath, other.rootPath)));
}
