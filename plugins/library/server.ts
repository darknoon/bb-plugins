// Library — one page for the docs, canvases, pages and images your agents and
// vaults hold. The server keeps an in-memory index of local sources (thread
// storage and folder / Obsidian vaults), watches them while the page is open,
// and serves image thumbnails.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  LIBRARY_TAG,
  RECENTS_TAG,
  libraryContract,
  type LibraryItemWire,
} from "./contract";
import { IMAGE_CONTENT_TYPES, extensionOf } from "./src/kinds";
import { LibraryIndex, type ThreadInfo } from "./src/library-index";
import {
  CANVAS_PREVIEW_MAX_BYTES,
  MARKDOWN_PREVIEW_BYTES,
  canvasPreview,
  markdownPreviewText,
  type ItemPreview,
} from "./src/preview";
import { queryItems, searchTokens } from "./src/query";
import {
  createThreadStorageSource,
  createVaultSource,
  mergeVaults,
  obsidianConfigVaults,
  parseVaultPathsSetting,
  scanForObsidianVaults,
  type VaultConfig,
} from "./src/sources";
import type { LibrarySource } from "./src/source";

const execFileAsync = promisify(execFile);

const RECENTS_KEY = "recents";
const RECENTS_MAX = 20;
const THREAD_BATCH = 200;
const THUMB_EDGE = 192;
const THUMB_MIN_BYTES = 96 * 1024;
const MENTION_RESULTS = 12;
const MENTION_INLINE_MAX_BYTES = 24 * 1024;

interface RecentEntry {
  id: string;
  openedAtMs: number;
  /** Snapshot, so a recent still shows while the index builds. */
  item: LibraryItemWire;
}

function canonical(candidate: string): string {
  try {
    return realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

export default async function plugin(bb: BbPluginApi) {
  const log = (message: string) => bb.log.info(message);
  const settings = bb.settings.define({
    includeThreads: {
      type: "boolean",
      label: "Index thread storage",
      description: "Docs, canvases, pages and images agents saved in this server's thread storage.",
      default: true,
    },
    detectObsidian: {
      type: "boolean",
      label: "Find Obsidian vaults",
      description: "Vaults Obsidian has opened, plus folders with a .obsidian directory in ~, ~/Obsidian and ~/Documents.",
      default: true,
    },
    includeDocsVaults: {
      type: "boolean",
      label: "Include bb Docs vaults",
      description: "Local vaults configured in the bb Docs plugin.",
      default: true,
    },
    vaultPaths: {
      type: "string",
      label: "More folders",
      description: "Absolute folder paths on this server's machine, one per line (~ allowed).",
      experimental_multiline: true,
      default: "",
    },
  });

  const index = new LibraryIndex(log);
  const threadRoot = path.join(bb.server.experimental_dataDir, "thread-storage");
  let localHostId: string | null = null;
  let hostLookup: Promise<void> | null = null;
  const hostId = () => localHostId;

  /** This server's own host: the one whose thread storage root is ours. */
  function findLocalHost(): Promise<void> {
    if (hostLookup !== null) return hostLookup;
    hostLookup = (async () => {
      const target = canonical(threadRoot);
      const hosts = await bb.sdk.hosts.list();
      for (const host of hosts) {
        if (host.status !== "connected") continue;
        try {
          const detail = await bb.sdk.hosts.get({ hostId: host.id });
          if (detail.threadStorageRootPath !== null && canonical(detail.threadStorageRootPath) === target) {
            localHostId = host.id;
            return;
          }
        } catch {
          // Skip hosts we can't read.
        }
      }
      bb.log.warn("library: could not identify this server's host; vault files won't open");
    })().catch((error: unknown) => {
      hostLookup = null;
      bb.log.warn(`library: host lookup failed: ${String(error)}`);
    });
    return hostLookup;
  }

  async function docsVaults(): Promise<VaultConfig[]> {
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "simple-notes",
        method: "listNotes",
        input: {},
        outputSchema: z.object({
          vaults: z.array(z.object({ name: z.string(), hostId: z.string().nullable(), rootPath: z.string() })),
        }),
      });
      return result.vaults
        .filter((vault) => vault.hostId === null || vault.hostId === localHostId)
        .map((vault) => ({ name: vault.name, rootPath: vault.rootPath, kind: "folder", origin: "docs" }) satisfies VaultConfig);
    } catch {
      return [];
    }
  }

  let sourcesReady: Promise<void> | null = null;
  async function configureSources(): Promise<void> {
    await findLocalHost();
    const values = await settings.get();
    const sources: LibrarySource[] = [];
    if (values.includeThreads && existsSync(threadRoot)) {
      sources.push(createThreadStorageSource({ root: threadRoot, hostId, log }));
    }
    const candidates: VaultConfig[] = [];
    for (const rootPath of parseVaultPathsSetting(values.vaultPaths)) {
      candidates.push({ name: path.basename(rootPath), rootPath, kind: "folder", origin: "setting" });
    }
    if (values.includeDocsVaults) candidates.push(...(await docsVaults()));
    if (values.detectObsidian) {
      for (const rootPath of [...obsidianConfigVaults(), ...scanForObsidianVaults()]) {
        candidates.push({ name: path.basename(rootPath), rootPath, kind: "obsidian", origin: "obsidian" });
      }
    }
    for (const vault of mergeVaults(candidates, [threadRoot, bb.server.experimental_dataDir])) {
      sources.push(createVaultSource(vault, hostId, log));
    }
    index.setSources(sources);
  }

  function ready(): Promise<void> {
    if (sourcesReady === null) {
      sourcesReady = configureSources()
        .then(() => index.ensureBuilt())
        .then(() => refreshThreads())
        .catch((error: unknown) => {
          sourcesReady = null;
          throw error;
        });
    }
    return sourcesReady;
  }

  settings.onChange(() => {
    sourcesReady = null;
    void ready().catch((error: unknown) => bb.log.warn(`library: reconfigure failed: ${String(error)}`));
  });

  // Thread titles and projects, for the owner column and the Projects nav.
  let projectNames = new Map<string, string>();
  let threadsLoading: Promise<void> | null = null;
  function refreshThreads(): Promise<void> {
    if (threadsLoading !== null) return threadsLoading;
    threadsLoading = (async () => {
      const ids = index.threadIds();
      const info = new Map<string, ThreadInfo>();
      try {
        const projects = await bb.sdk.projects.list({ includePersonal: true });
        projectNames = new Map(projects.map((project) => [project.id, project.name]));
      } catch (error) {
        bb.log.warn(`library: project list failed: ${String(error)}`);
      }
      for (let start = 0; start < ids.length; start += THREAD_BATCH) {
        const batch = ids.slice(start, start + THREAD_BATCH);
        const found = new Set<string>();
        for (const archived of [false, true]) {
          const remaining = batch.filter((id) => !found.has(id));
          if (remaining.length === 0) break;
          try {
            const threads = await bb.sdk.threads.list({ threadIds: remaining, includeHidden: true, archived, limit: THREAD_BATCH });
            for (const thread of threads) {
              found.add(thread.id);
              info.set(thread.id, {
                title: thread.title ?? thread.titleFallback ?? null,
                projectId: thread.projectId,
                projectName: projectNames.get(thread.projectId) ?? null,
                deleted: thread.deletedAt !== null,
              });
            }
          } catch (error) {
            bb.log.warn(`library: thread lookup failed: ${String(error)}`);
          }
        }
        for (const id of batch) {
          if (!found.has(id)) info.set(id, { title: null, projectId: null, projectName: null, deleted: true });
        }
      }
      index.setThreadInfo(info);
    })().finally(() => {
      threadsLoading = null;
    });
    return threadsLoading;
  }

  // Live updates: coalesce index changes into one tag invalidation, and pick
  // up thread metadata for threads that appeared since the last lookup.
  let invalidateTimer: ReturnType<typeof setTimeout> | null = null;
  const stopListening = index.onChange(() => {
    if (invalidateTimer !== null) return;
    invalidateTimer = setTimeout(() => {
      invalidateTimer = null;
      bb.rpc.experimental_invalidate([LIBRARY_TAG]);
      const known = index.knownThreadIds();
      if (index.threadIds().some((id) => !known.has(id))) void refreshThreads();
    }, 250);
  });

  async function readRecents(): Promise<RecentEntry[]> {
    return (await bb.storage.kv.get<RecentEntry[]>(RECENTS_KEY)) ?? [];
  }

  bb.rpc.register(libraryContract, {
    library_query: async (input) => {
      await ready();
      const result = queryItems(index.items(), input);
      return { ...result, status: index.getStatus() };
    },
    library_sidebar: async () => {
      await ready();
      const items = index.items();
      const sourceCounts = new Map<string, number>();
      const projectCounts = new Map<string, number>();
      for (const item of items) {
        if (item.kind === "image") continue;
        sourceCounts.set(item.sourceId, (sourceCounts.get(item.sourceId) ?? 0) + 1);
        if (item.owner?.kind === "thread" && item.owner.projectId !== null) {
          projectCounts.set(item.owner.projectId, (projectCounts.get(item.owner.projectId) ?? 0) + 1);
        }
      }
      const recents = (await readRecents()).map((entry) => index.wire(entry.id) ?? entry.item);
      return {
        sources: index.listSources().map((source) => ({
          id: source.id,
          label: source.label,
          kind: source.kind,
          description: source.description,
          count: sourceCounts.get(source.id) ?? 0,
        })),
        projects: [...projectCounts.entries()]
          .map(([id, count]) => ({ id, name: projectNames.get(id) ?? id, count }))
          .sort((left, right) => left.name.localeCompare(right.name)),
        recents,
        status: index.getStatus(),
      };
    },
    library_open: async ({ id }) => {
      const item = index.wire(id);
      if (item === undefined) return { ok: false };
      const recents = (await readRecents()).filter((entry) => entry.id !== id);
      recents.unshift({ id, openedAtMs: Date.now(), item });
      await bb.storage.kv.set(RECENTS_KEY, recents.slice(0, RECENTS_MAX));
      bb.rpc.experimental_invalidate([RECENTS_TAG]);
      return { ok: true };
    },
    library_rescan: async () => {
      await ready();
      await index.rebuild();
      void refreshThreads();
      return { ok: true };
    },
  });

  // Watch sources only while a library page is on screen.
  for (const method of ["library_query", "library_sidebar"] as const) {
    bb.rpc.experimental_whileWatched(method, (_read, signal) => {
      index.retainWatch(signal);
    });
  }

  // Image bytes for thumbnails. Only indexed images are served, so this route
  // can't read arbitrary files. Large rasters are downscaled with `sips` on
  // macOS and cached in the temp dir.
  const thumbDir = path.join(os.tmpdir(), "bb-library-thumbs");
  const thumbsInFlight = new Map<string, Promise<string | null>>();
  async function thumbnail(localPath: string, sizeBytes: number, modifiedAtMs: number): Promise<string | null> {
    if (process.platform !== "darwin" || sizeBytes < THUMB_MIN_BYTES) return null;
    const key = createHash("sha1").update(`${localPath}\0${sizeBytes}\0${modifiedAtMs}`).digest("hex");
    const out = path.join(thumbDir, `${key}.jpg`);
    if (existsSync(out)) return out;
    let pending = thumbsInFlight.get(key);
    if (pending === undefined) {
      pending = (async () => {
        try {
          mkdirSync(thumbDir, { recursive: true });
          await execFileAsync("/usr/bin/sips", ["-Z", String(THUMB_EDGE), "-s", "format", "jpeg", localPath, "--out", out], {
            timeout: 15_000,
          });
          return existsSync(out) ? out : null;
        } catch {
          return null;
        } finally {
          thumbsInFlight.delete(key);
        }
      })();
      thumbsInFlight.set(key, pending);
    }
    return pending;
  }

  bb.http.route("GET", "/file", async (c) => {
    const id = c.req.query("id") ?? "";
    const wantThumb = c.req.query("thumb") === "1";
    await ready();
    const found = index.get(id);
    if (found === undefined || found.item.localPath === null) {
      return new Response("Not found", { status: 404 });
    }
    if (found.item.kind === "html") {
      // Grid card preview in a sandboxed iframe. Scripts may run (many agent
      // pages build their DOM in JS, and bb's own HTML preview allows them),
      // but never same-origin; the CSP sandbox holds if opened directly too.
      try {
        const body = await readFile(found.item.localPath);
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox allow-scripts",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }
    if (found.item.kind !== "image") {
      return new Response("Not found", { status: 404 });
    }
    const ext = extensionOf(found.item.path);
    const headers: Record<string, string> = {
      "Content-Type": IMAGE_CONTENT_TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    };
    try {
      let filePath = found.item.localPath;
      if (wantThumb && ext !== "svg" && ext !== "gif") {
        const info = await stat(filePath);
        const thumb = await thumbnail(filePath, info.size, Math.round(info.mtimeMs));
        if (thumb !== null) {
          filePath = thumb;
          headers["Content-Type"] = "image/jpeg";
        }
      }
      const body = await readFile(filePath);
      return new Response(body, { status: 200, headers });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });

  // Grid card previews: a Markdown snippet, or a canvas's node geometry.
  // Clients put the item's mtime in the URL, so a cached answer is never stale.
  async function readPrefix(filePath: string, bytes: number): Promise<{ text: string; truncated: boolean }> {
    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.alloc(bytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, bytes + 1, 0);
      const truncated = bytesRead > bytes;
      const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer.subarray(0, Math.min(bytesRead, bytes)));
      return { text, truncated };
    } finally {
      await handle.close();
    }
  }

  async function itemPreview(kind: string, filePath: string, sizeBytes: number): Promise<ItemPreview> {
    if (sizeBytes === 0) return { kind: "empty" };
    if (kind === "markdown") {
      const { text, truncated } = await readPrefix(filePath, MARKDOWN_PREVIEW_BYTES);
      const body = markdownPreviewText(text, truncated);
      return body === "" ? { kind: "empty" } : { kind: "markdown", text: body };
    }
    if (kind === "canvas" && sizeBytes <= CANVAS_PREVIEW_MAX_BYTES) {
      return canvasPreview(await readFile(filePath, "utf8")) ?? { kind: "empty" };
    }
    return { kind: "empty" };
  }

  bb.http.route("GET", "/preview", async (c) => {
    const id = c.req.query("id") ?? "";
    await ready();
    const found = index.get(id);
    if (found === undefined || found.item.localPath === null) {
      return new Response("Not found", { status: 404 });
    }
    let preview: ItemPreview;
    try {
      preview = await itemPreview(found.item.kind, found.item.localPath, found.item.sizeBytes);
    } catch {
      preview = { kind: "empty" };
    }
    return new Response(JSON.stringify(preview), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  // @-mention any library item from the composer.
  bb.ui.registerMentionProvider({
    id: "library",
    label: "Library",
    async search({ query }) {
      if (index.getStatus().phase !== "ready") {
        void ready().catch(() => undefined);
        return [];
      }
      const tokens = searchTokens(query);
      if (tokens.length === 0) return [];
      const result = queryItems(index.items(), {
        scope: { kind: "all" },
        tab: "all",
        text: query,
        sort: "modified",
        direction: "desc",
        limit: MENTION_RESULTS,
      });
      return result.items.map((item) => ({
        id: item.id,
        title: item.title,
        subtitle: item.owner?.kind === "thread" ? (item.owner.title ?? item.folder) : item.folder,
        icon: item.kind === "canvas" ? "LayoutDashboard" : item.kind === "html" ? "Globe" : "FileText",
      }));
    },
    async resolve(itemId) {
      await ready();
      const found = index.get(itemId);
      const wire = index.wire(itemId);
      if (found === undefined || wire === undefined || found.item.localPath === null) {
        throw new Error("That library item no longer exists.");
      }
      const lines = [
        `Library item: ${wire.title}`,
        `Path: ${found.item.localPath}`,
        wire.owner?.kind === "thread" ? `From thread: ${wire.owner.title ?? wire.owner.threadId} (${wire.owner.threadId})` : null,
      ].filter((line): line is string => line !== null);
      if (wire.kind === "markdown" && wire.sizeBytes <= MENTION_INLINE_MAX_BYTES) {
        try {
          lines.push("", "Content:", await readFile(found.item.localPath, "utf8"));
        } catch {
          // The path alone is enough for the agent to read it.
        }
      }
      return { context: lines.join("\n") };
    },
  });

  // `bb library`: status and search for agents and for checking the index.
  bb.cli.register({
    name: "library",
    summary: "Search the Library index of thread docs and vault notes",
    commands: [
      { name: "status", summary: "Index size, sources and last scan time", usage: "bb library status [--json]" },
      { name: "search", summary: "Find docs by title, path or thread", usage: "bb library search <text> [--kind markdown|canvas|html|image] [--json]" },
      { name: "rescan", summary: "Re-walk every source", usage: "bb library rescan" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const args = argv.filter((arg) => arg !== "--json");
      const [command, ...rest] = args;
      if (command === "status") {
        await ready();
        const status = index.getStatus();
        const sources = index.listSources().map((source) => ({ id: source.id, label: source.label, root: source.description }));
        if (json) return { exitCode: 0, stdout: JSON.stringify({ status, sources }) };
        return {
          exitCode: 0,
          stdout: [
            `${status.itemCount} items, last scan ${status.lastScanMs ?? "?"}ms, watching: ${status.watching ? "yes" : "no"}`,
            ...sources.map((source) => `  ${source.label}  ${source.root}`),
          ].join("\n"),
        };
      }
      if (command === "rescan") {
        await ready();
        await index.rebuild();
        return { exitCode: 0, stdout: `Rescanned in ${index.getStatus().lastScanMs}ms (${index.getStatus().itemCount} items).` };
      }
      if (command === "search") {
        const kindIndex = rest.indexOf("--kind");
        const kind = kindIndex === -1 ? null : rest[kindIndex + 1];
        const text = rest.filter((_arg, position) => kindIndex === -1 || (position !== kindIndex && position !== kindIndex + 1)).join(" ");
        const tab = kind === "markdown" || kind === "canvas" || kind === "html" || kind === "image" ? kind : "all";
        await ready();
        const result = queryItems(index.items(), { scope: { kind: "all" }, tab, text, sort: "modified", direction: "desc", limit: 30 });
        const rows = result.items.map((item) => ({
          title: item.title,
          kind: item.kind,
          path: index.get(item.id)?.item.localPath ?? item.path,
          thread: item.owner?.kind === "thread" ? item.owner.threadId : null,
          modified: new Date(item.modifiedAtMs).toISOString(),
        }));
        if (json) return { exitCode: 0, stdout: JSON.stringify({ total: result.total, items: rows }) };
        return {
          exitCode: 0,
          stdout:
            rows.length === 0
              ? "No matches."
              : [`${result.total} matches${result.total > rows.length ? ` (showing ${rows.length})` : ""}`, ...rows.map((row) => `${row.modified.slice(0, 10)}  ${row.title}\n    ${row.path}`)].join("\n"),
        };
      }
      return {
        exitCode: command === undefined || command === "help" || command === "--help" ? 0 : 1,
        stdout: "Usage:\n  bb library status [--json]\n  bb library search <text> [--kind markdown|canvas|html|image] [--json]\n  bb library rescan",
      };
    },
  });

  bb.onDispose(() => {
    stopListening();
    if (invalidateTimer !== null) clearTimeout(invalidateTimer);
    index.dispose();
  });
}
