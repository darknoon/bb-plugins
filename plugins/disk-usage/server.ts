import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, lstatSync, readdirSync, statSync, statfsSync } from "node:fs";
import { rm, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { annotate, cacheFile, checkRemovable, fmtBytes, outline, type ViewNode } from "./model";

const progressSchema = z.object({
  files: z.number(),
  dirs: z.number(),
  bytes: z.number(),
  skipped: z.number(),
  current: z.string().optional(),
  ms: z.number(),
});
/** What a running scan is expected to total, for a progress bar and time left. */
const expectSchema = z.object({
  /** "history": the last finished scan of this folder; "disk": the volume's used space. */
  source: z.enum(["history", "disk"]),
  bytes: z.number(),
  files: z.number().nullable(),
  ms: z.number().nullable(),
});
export type Expect = z.infer<typeof expectSchema>;
export type Progress = z.infer<typeof progressSchema>;
const stateSchema = z.object({
  phase: z.enum(["starting", "idle", "scanning", "cancelling", "ready", "error"]),
  root: z.string().nullable(),
  /** Folder being scanned right now (differs from root while grafting a "Scan anyway"). */
  scanning: z.string().nullable(),
  progress: progressSchema.nullable(),
  expect: expectSchema.nullable(),
  last: progressSchema.extend({ root: z.string(), at: z.number(), cancelled: z.boolean() }).nullable(),
  error: z.string().nullable(),
  home: z.string(),
  /** Privacy-guarded folders are skipped automatically only on macOS hosts. */
  macos: z.boolean(),
  allowed: z.array(z.string()),
  /** Mounted disks: "/" plus anything under /Volumes, with size and free space. */
  disks: z.array(z.object({ path: z.string(), name: z.string(), size: z.number(), free: z.number(), saved: z.boolean() })),
  /** Other folders with a saved scan (not home, not a disk). */
  folders: z.array(z.string()),
  /** The delete-set run in progress (or the last one, until dismissed). */
  job: z
    .object({
      mode: z.enum(["trash", "delete"]),
      total: z.number(),
      done: z.number(),
      failed: z.number(),
      freed: z.number(),
      bytes: z.number(),
      current: z.string().nullable(),
      running: z.boolean(),
    })
    .nullable(),
});
export type State = z.infer<typeof stateSchema>;
const suggestionSchema = z.object({
  id: z.string(),
  path: z.string(),
  size: z.number(),
  reason: z.string(),
  threadId: z.string(),
  at: z.number(),
  /** open = in the delete set; queued/removing while a run works through it. */
  status: z.enum(["open", "queued", "removing", "trashed", "deleted", "failed", "dismissed", "gone"]),
  error: z.string().nullable().optional(),
});
export type Suggestion = z.infer<typeof suggestionSchema>;
const ok = z.object({ ok: z.boolean(), message: z.string().optional() });
const viewNode: z.ZodType<ViewNode> = z.any();

export const contract = defineRpcContract({
  state: { input: z.null(), output: stateSchema },
  scan: { input: z.object({ root: z.string().min(1) }), output: ok },
  /** Show a folder: switch to its saved scan if there is one, else scan it. */
  open: { input: z.object({ root: z.string().min(1) }), output: ok },
  cancel: { input: z.null(), output: ok },
  allow: { input: z.object({ path: z.string() }), output: ok },
  forget: { input: z.object({ path: z.string() }), output: ok },
  view: { input: z.object({ path: z.string(), depth: z.number().int().min(1).max(6) }), output: viewNode },
  suggestions: { input: z.null(), output: z.array(suggestionSchema) },
  add: { input: z.object({ path: z.string(), reason: z.string().max(500).optional() }), output: ok },
  dismiss: { input: z.object({ id: z.string() }), output: ok },
  clear: { input: z.null(), output: ok },
  run: { input: z.object({ mode: z.enum(["trash", "delete"]) }), output: ok },
  stopRun: { input: z.null(), output: ok },
});

/** Where the compiled Rust core lives, next to dist/ or the sources. */
function binary(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const c of [path.join(here, "..", "bin", "diskscan"), path.join(here, "bin", "diskscan")]) if (existsSync(c)) return c;
  throw Error("diskscan binary missing: run `npm run build:core` in plugins/disk-usage");
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export default function diskUsage(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE suggestions(id TEXT PRIMARY KEY, path TEXT NOT NULL, size INTEGER NOT NULL, reason TEXT NOT NULL,
       threadId TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL)`,
    `CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  ]);
  // Added after the first release; migrate() does not re-run on existing databases here.
  if (!(db.prepare("PRAGMA table_info(suggestions)").all() as { name: string }[]).some((c) => c.name === "error"))
    db.exec("ALTER TABLE suggestions ADD COLUMN error TEXT");
  const getSetting = <T>(k: string, d: T): T => {
    const r = db.prepare("SELECT value FROM settings WHERE key=?").get(k) as { value: string } | undefined;
    return r ? JSON.parse(r.value) : d;
  };
  const setSetting = (k: string, v: unknown) =>
    db.prepare("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, JSON.stringify(v));

  const home = os.homedir();

  // ---- bb folder titles: thread-storage/<thread> and thread workspaces get the thread's title.
  // Only this plugin knows about bb; the Rust core just reports paths.
  let titles = new Map<string, { title: string; threadId: string }>();
  let titlesAt = 0;
  let titlesJob: Promise<void> | null = null;
  async function loadTitles() {
    const threads: { id: string; environmentId: string | null; title: string | null; titleFallback?: string | null; updatedAt: number }[] = [];
    for (const archived of [false, true])
      for (let offset = 0; ; offset += 200) {
        const page = await bb.sdk.threads.list({ limit: 200, offset, archived, includeHidden: true });
        threads.push(...(page as typeof threads));
        if (page.length < 200) break;
      }
    const name = (t: (typeof threads)[number]) => (t.title || t.titleFallback || "").trim().slice(0, 80);
    const byId = new Map(threads.map((t) => [t.id, t]));
    const byEnv = new Map<string, (typeof threads)[number]>();
    for (const t of threads) {
      const prev = t.environmentId ? byEnv.get(t.environmentId) : undefined;
      if (t.environmentId && name(t) && (!prev || t.updatedAt > prev.updatedAt)) byEnv.set(t.environmentId, t);
    }
    const next = new Map<string, { title: string; threadId: string }>();
    for (let offset = 0; ; offset += 200) {
      const page = await bb.sdk.environments.list({ limit: 200, offset });
      for (const e of page) {
        // Project checkouts keep their folder name; per-thread workspaces get the thread title.
        if (!e.isWorktree && e.workspaceProvisionType !== "personal") continue;
        const t = byEnv.get(e.id);
        if (t && e.path) next.set(e.path, { title: name(t), threadId: t.id });
      }
      if (page.length < 200) break;
    }
    const storage = process.env.BB_THREAD_STORAGE ? path.dirname(process.env.BB_THREAD_STORAGE) : path.join(home, ".bb", "thread-storage");
    for (const t of byId.values()) if (name(t)) next.set(path.join(storage, t.id), { title: name(t), threadId: t.id });
    titles = next;
    titlesAt = Date.now();
  }
  /** Titles at most two minutes old; a refresh never blocks a view for long. */
  async function freshTitles() {
    if (Date.now() - titlesAt > 120_000 && !titlesJob)
      titlesJob = loadTitles()
        .catch((e) => console.warn("disk-usage: thread titles unavailable", e))
        .finally(() => (titlesJob = null));
    if (titlesJob && titlesAt === 0) await Promise.race([titlesJob, new Promise((r) => setTimeout(r, 3000))]);
    return titles;
  }

  const state: State = {
    phase: "starting",
    root: null,
    scanning: null,
    progress: null,
    expect: null,
    last: getSetting("last", null),
    error: null,
    home,
    macos: process.platform === "darwin",
    allowed: getSetting("allowed", [] as string[]),
    disks: [],
    folders: [],
    job: null,
  };
  /** Roots of saved scans, decoded from the cache file names. */
  function listFolders(skip: string[]): string[] {
    let names: string[] = [];
    try {
      names = readdirSync(path.dirname(cacheFile("/", home)));
    } catch {}
    return names
      .filter((n) => n.endsWith(".json"))
      .map((n) => n.slice(0, -5).replaceAll("%2F", "/").replaceAll("%25", "%"))
      .filter((r) => r.startsWith("/") && !skip.includes(r))
      .sort();
  }
  /** "/" and each real volume under /Volumes (skips the "Macintosh HD" link to /). */
  function listDisks(): State["disks"] {
    const out: State["disks"] = [];
    const add = (p: string, name: string) => {
      try {
        const fs = statfsSync(p);
        out.push({ path: p, name, size: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize, saved: existsSync(cacheFile(p, home)) });
      } catch {}
    };
    add("/", process.platform === "darwin" ? "Whole Mac" : "/");
    if (process.platform === "darwin") {
      let names: string[] = [];
      try {
        names = readdirSync("/Volumes");
      } catch {}
      const volDev = statSync("/Volumes").dev;
      for (const n of names) {
        const p = `/Volumes/${n}`;
        try {
          const st = lstatSync(p);
          if (st.isDirectory() && st.dev !== volDev) add(p, n);
        } catch {}
      }
    }
    return out;
  }
  const publish = () => bb.realtime.publish("state", {});

  // The tree is cached in the same place the `diskscan` CLI uses, so agents'
  // `bb disk-usage show` and this panel share one scan.
  let synced = 0;
  const save = () =>
    state.root
      ? call({ cmd: "save", file: cacheFile(state.root, home) }).then(
          () => (synced = Date.now()),
          (e) => bb.log.warn(`save failed: ${e}`),
        )
      : Promise.resolve();
  async function load(root: string) {
    const s = await call<{ root: string; size: number; files: number; scannedAt: number }>({ cmd: "load", file: cacheFile(root, home) });
    synced = Date.now();
    state.root = s.root;
    state.phase = "ready";
    // The status line describes the scan on screen.
    if (state.last?.root !== s.root) {
      const h = history()[s.root];
      state.last = { root: s.root, files: s.files, dirs: 0, bytes: s.size, skipped: h?.skipped ?? 0, ms: h?.ms ?? 0, cancelled: false, at: s.scannedAt };
      setSetting("last", state.last); // so a plugin restart reopens the scan on screen
    }
  }
  /** Pick up a scan the CLI refreshed since we last loaded or saved. */
  async function syncFromCache() {
    if (!state.root || state.phase === "scanning" || state.phase === "cancelling") return;
    try {
      if (statSync(cacheFile(state.root, home)).mtimeMs > synced + 1000) await load(state.root);
    } catch {}
  }

  // ---- the Rust core as a child process -----------------------------------
  let child: ChildProcessWithoutNullStreams | null = null;
  const pending = new Map<string, Pending>();
  let disposed = false;
  let restarts = 0;

  function call<T = any>(cmd: Record<string, unknown>): Promise<T> {
    if (!child) return Promise.reject(Error(state.error ?? "Scanner is not running"));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child!.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
    });
  }

  function onLine(line: string) {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return bb.log.warn(`diskscan: ${line.slice(0, 200)}`);
    }
    if (m.event) return onEvent(m);
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    m.ok ? p.resolve(m.result) : p.reject(Error(m.error));
  }

  let lastPublish = 0;
  function onEvent(m: any) {
    if (m.event === "ready") return;
    if (m.event === "scan_started") {
      state.phase = "scanning";
      state.scanning = m.root;
      state.progress = null;
      state.error = null;
    } else if (m.event === "progress") {
      if (state.phase !== "cancelling") state.phase = "scanning";
      state.progress = progressSchema.parse(m);
      // Progress arrives every 250ms; the UI refetches on each publish.
      if (Date.now() - lastPublish < 400) return;
    } else if (m.event === "scan_done") {
      const { files, dirs, bytes, skipped, ms, cancelled } = m;
      state.scanning = null;
      state.progress = null;
      state.expect = null;
      if (!m.graft) {
        state.last = { root: m.root, files, dirs, bytes, skipped, ms, cancelled, at: Date.now() };
        setSetting("last", state.last);
        if (!cancelled) setSetting("history", { ...history(), [m.root]: { bytes, files, ms, skipped } });
      }
      if (cancelled) state.phase = state.root ? "ready" : "idle";
      else {
        if (!m.graft) state.root = m.root;
        state.phase = "ready";
        save();
        markGone();
      }
    }
    lastPublish = Date.now();
    publish();
  }

  function start() {
    let bin: string;
    try {
      bin = binary();
    } catch (e) {
      state.phase = "error";
      state.error = String((e as Error).message);
      return publish();
    }
    const c = spawn(bin, ["serve"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: home } });
    child = c;
    let buf = "";
    c.stdout.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    c.stderr.setEncoding("utf8").on("data", (d: string) => bb.log.warn(`diskscan: ${d.trim()}`));
    c.on("exit", (code) => {
      child = null;
      for (const p of pending.values()) p.reject(Error("Scanner exited"));
      pending.clear();
      if (disposed) return;
      state.phase = "error";
      state.scanning = null;
      state.error = `Scanner exited (code ${code}); restarting`;
      publish();
      if (restarts++ < 5) setTimeout(start, 1000 * restarts);
    });
    const prev = state.last?.root ?? home;
    if (existsSync(cacheFile(prev, home)))
      load(prev)
        .then(publish)
        .catch((e) => {
          bb.log.warn(`could not load saved scan: ${e}`);
          state.phase = "idle";
          publish();
        });
    else {
      state.phase = "idle";
      publish();
    }
  }
  start();
  bb.onDispose(() => {
    disposed = true;
    child?.kill();
  });

  // ---- suggestions -------------------------------------------------------
  const suggestions = () =>
    db
      .prepare(
        "SELECT * FROM suggestions ORDER BY status IN ('open','queued','removing') DESC, CASE WHEN status IN ('open','queued','removing') THEN size END DESC, at DESC LIMIT 500",
      )
      .all() as Suggestion[];
  const setStatus = (where: string, status: Suggestion["status"], ...args: unknown[]) =>
    db.prepare(`UPDATE suggestions SET status=? WHERE status='open' AND ${where}`).run(status, ...args);
  const setItem = (id: string, status: Suggestion["status"], error: string | null = null) =>
    db.prepare("UPDATE suggestions SET status=?, error=? WHERE id=?").run(status, error, id);
  // A run interrupted by a restart leaves items queued; put them back in the set.
  db.prepare("UPDATE suggestions SET status='open' WHERE status IN ('queued','removing')").run();

  /** Add to the delete set (agents and the human both use this). */
  async function addToSet(p: string, reason: string, threadId: string): Promise<string> {
    if (!state.root) throw Error("No scan yet");
    const bad = checkRemovable(p, state.root, home);
    if (bad) throw Error(bad);
    const size = await sizeOf(p);
    if (size === null) throw Error("Not in the current scan");
    const dup = db.prepare("SELECT id FROM suggestions WHERE path=? AND status='open'").get(p) as { id: string } | undefined;
    if (dup) db.prepare("UPDATE suggestions SET reason=?, size=?, threadId=?, at=? WHERE id=?").run(reason, size, threadId, Date.now(), dup.id);
    else db.prepare("INSERT INTO suggestions(id,path,size,reason,threadId,at,status) VALUES(?,?,?,?,?,?,?)").run(randomUUID(), p, size, reason, threadId, Date.now(), "open");
    publish();
    return fmtBytes(size);
  }

  async function removeOne(p: string, mode: "trash" | "delete"): Promise<number> {
    if (!state.root) throw Error("No scan yet");
    const bad = checkRemovable(p, state.root, home);
    if (bad) throw Error(bad);
    await lstat(p);
    if (mode === "trash")
      await new Promise<void>((res, rej) =>
        execFile("/usr/bin/trash", [p], (err, _o, stderr) => (err ? rej(Error(stderr.trim() || err.message)) : res())),
      );
    else await rm(p, { recursive: true, force: false });
    const freed = await call<{ removed: number }>({ cmd: "remove", path: p }).catch(() => ({ removed: 0 }));
    bb.log.info(`${mode === "trash" ? "Trashed" : "Deleted"} ${p} (${fmtBytes(freed.removed)})`);
    return freed.removed;
  }

  let stopRequested = false;
  /** Work through the delete set one item at a time, publishing progress. */
  async function runSet(mode: "trash" | "delete") {
    // Parents first, so a child inside a removed folder is simply "gone".
    const items = suggestions()
      .filter((i) => i.status === "open")
      .sort((a, b) => a.path.length - b.path.length);
    for (const i of items) setItem(i.id, "queued");
    stopRequested = false;
    state.job = { mode, total: items.length, done: 0, failed: 0, freed: 0, bytes: items.reduce((t, i) => t + i.size, 0), current: null, running: true };
    publish();
    for (const i of items) {
      if (stopRequested) {
        setItem(i.id, "open");
        continue;
      }
      state.job.current = i.path;
      setItem(i.id, "removing");
      publish();
      try {
        if (!existsSync(i.path)) setItem(i.id, "gone");
        else {
          state.job.freed += await removeOne(i.path, mode);
          setItem(i.id, mode === "trash" ? "trashed" : "deleted");
        }
      } catch (e) {
        state.job.failed++;
        setItem(i.id, "failed", String((e as Error).message ?? e));
      }
      state.job.done++;
      publish();
    }
    state.job.current = null;
    state.job.running = false;
    save();
    publish();
  }

  /** After a fresh scan, close suggestions whose path no longer exists. */
  function markGone() {
    for (const s of suggestions().filter((s) => s.status === "open"))
      if (!existsSync(s.path)) setStatus("id=?", "gone", s.id);
  }

  async function sizeOf(p: string): Promise<number | null> {
    try {
      const v = await call<ViewNode>({ cmd: "view", path: p, depth: 0, min_frac: 0 });
      return v.size;
    } catch {
      return null;
    }
  }

  const history = () => {
    const h = getSetting<Record<string, { bytes: number; files: number; ms: number; skipped?: number }>>("history", {});
    // Seed from the last scan recorded before history existed.
    if (state.last && !state.last.cancelled && !h[state.last.root]) h[state.last.root] = { bytes: state.last.bytes, files: state.last.files, ms: state.last.ms };
    return h;
  };
  function expectFor(root: string): Expect | null {
    const h = history()[root];
    if (h) return { source: "history", bytes: h.bytes, files: h.files, ms: h.ms };
    // A whole-volume scan: the volume's used space (APFS reports the container).
    try {
      const st = statSync(root);
      const parent = statSync(path.dirname(root));
      if (root === "/" || st.dev !== parent.dev) {
        const fs = statfsSync(root);
        return { source: "disk", bytes: (fs.blocks - fs.bfree) * fs.bsize, files: null, ms: null };
      }
    } catch {}
    return null;
  }

  async function startScan(root: string, graft = false, by = "panel") {
    const norm = path.resolve(root.replace(/^~(?=$|\/)/, home));
    bb.log.info(`${graft ? "Scan anyway" : "Scan"} of ${norm} started from ${by}`);
    await call({ cmd: "scan", root: norm, home, allow: state.allowed, graft });
    state.phase = "scanning";
    state.scanning = norm;
    state.expect = graft ? null : expectFor(norm);
    publish();
    return norm;
  }

  // ---- RPC (UI only; the destructive `remove` is never exposed to agents) -
  bb.rpc.register(contract, {
    async state() {
      await syncFromCache();
      state.disks = listDisks();
      state.folders = listFolders([home, ...state.disks.map((d) => d.path)]);
      return state;
    },
    async scan({ root }) {
      await startScan(root);
      return { ok: true };
    },
    async open({ root }) {
      const norm = path.resolve(root.replace(/^~(?=$|\/)/, home));
      if (state.phase === "scanning" || state.phase === "cancelling") throw Error("A scan is running");
      if (norm === state.root) return { ok: true };
      if (existsSync(cacheFile(norm, home))) {
        await load(norm);
        bb.log.info(`Switched to saved scan of ${norm}`);
        publish();
        return { ok: true };
      }
      await startScan(norm);
      return { ok: true };
    },
    async cancel() {
      await call({ cmd: "cancel" });
      if (state.phase === "scanning") state.phase = "cancelling";
      publish();
      return { ok: true };
    },
    async allow({ path: p }) {
      if (!state.allowed.includes(p)) state.allowed = [...state.allowed, p];
      setSetting("allowed", state.allowed);
      // Scan just that folder and graft it into the current tree.
      await startScan(p, true);
      return { ok: true };
    },
    async forget({ path: p }) {
      state.allowed = state.allowed.filter((a) => a !== p);
      setSetting("allowed", state.allowed);
      publish();
      return { ok: true };
    },
    view: async ({ path: p, depth }) => annotate(await call<ViewNode>({ cmd: "view", path: p, depth, min_frac: 0.004 }), await freshTitles()),
    suggestions: () => suggestions(),
    async add({ path: p, reason }) {
      const size = await addToSet(p, reason?.trim() || "Added by you", "");
      return { ok: true, message: `Added to delete set (${size})` };
    },
    dismiss({ id }) {
      db.prepare("UPDATE suggestions SET status='dismissed' WHERE id=? AND status IN ('open','failed')").run(id);
      publish();
      return { ok: true };
    },
    clear() {
      db.prepare("UPDATE suggestions SET status='dismissed' WHERE status IN ('open','failed')").run();
      if (state.job && !state.job.running) state.job = null;
      publish();
      return { ok: true };
    },
    run({ mode }) {
      if (state.job?.running) throw Error("Already removing the delete set");
      runSet(mode).catch((e) => bb.log.warn(`delete set run failed: ${e}`));
      return { ok: true };
    },
    stopRun() {
      stopRequested = true;
      return { ok: true };
    },
  });

  // ---- agent tools: read the scan and suggest, never delete --------------
  const needScan = () => {
    if (!state.root) throw Error("No disk scan yet. Ask the human to open Disk Usage in the bb sidebar and press Scan, or call disk_usage_scan.");
  };
  bb.agents.registerTool({
    name: "disk_usage_scan",
    description:
      "Start a Disk Usage scan of a folder (default: home). Privacy-protected macOS folders (Photos, Messages, Mail, Desktop, Documents, Downloads, app containers…) are skipped; only the human can allow them from the Disk Usage panel. Returns immediately; poll disk_usage_view until the scan is done.",
    presentation: { label: { pending: "Starting disk scan", completed: "Started disk scan" } },
    parameters: z.object({ root: z.string().optional().describe("Absolute folder to scan; ~ allowed. Default: home.") }),
    async execute({ root }, ctx) {
      if (state.phase === "scanning") return `A scan of ${state.scanning} is already running.`;
      const r = await startScan(root ?? home, false, `agent thread ${ctx.threadId}`);
      return `Scanning ${r}. The human can watch progress in the Disk Usage panel.`;
    },
  });
  bb.agents.registerTool({
    name: "disk_usage_view",
    description:
      "Show the largest folders and files under a path from the latest Disk Usage scan, as an indented outline with sizes. Skipped folders were not read (privacy-protected or other volumes).",
    presentation: { label: { pending: "Reading disk usage", completed: "Read disk usage" } },
    parameters: z.object({
      path: z.string().optional().describe("Absolute path inside the scan. Default: scan root."),
      depth: z.number().int().min(1).max(4).optional().describe("Levels to expand (default 2)."),
      largestFiles: z.number().int().min(0).max(200).optional().describe("Also list this many largest individual files (≥256 KB) under the path."),
    }),
    async execute({ path: p, depth, largestFiles }) {
      await syncFromCache();
      if (state.phase === "scanning")
        return `Scan of ${state.scanning} still running: ${state.progress ? `${state.progress.files} files, ${fmtBytes(state.progress.bytes)} so far` : "starting"}. Try again shortly.`;
      needScan();
      const target = p ?? state.root!;
      const v = annotate(await call<ViewNode>({ cmd: "view", path: target, depth: depth ?? 2, min_frac: 0.01 }), await freshTitles());
      let text = `Scan of ${state.root} from ${new Date(v.scannedAt ?? 0).toISOString()}:\n${outline(v)}`;
      if (largestFiles) {
        const top = await call<{ files: { path: string; size: number }[] }>({ cmd: "top", path: target, limit: largestFiles });
        text += `\n\nLargest files:\n${top.files.map((f) => `${fmtBytes(f.size).padStart(9)}  ${f.path}`).join("\n")}`;
      }
      return text;
    },
  });
  bb.agents.registerTool({
    name: "disk_usage_suggest",
    description:
      "Add files or folders to the human's delete set in the Disk Usage panel. The human reviews the set and removes everything in it (Trash or permanent) with one button; you cannot delete anything yourself. Give a specific reason (what it is, why it is safe, how to regenerate it).",
    presentation: { label: { pending: "Suggesting cleanup", completed: "Suggested cleanup" } },
    parameters: z.object({
      items: z
        .array(z.object({ path: z.string().describe("Absolute path from the scan."), reason: z.string().min(5).max(500) }))
        .min(1)
        .max(50),
    }),
    async execute({ items }, ctx) {
      needScan();
      const out: string[] = [];
      for (const it of items) {
        try {
          out.push(`added ${it.path} (${await addToSet(it.path, it.reason, ctx.threadId)})`);
        } catch (e) {
          out.push(`skipped ${it.path}: ${(e as Error).message}`);
        }
      }
      publish();
      return out.join("\n") + "\nThe human reviews the delete set in the Disk Usage panel.";
    },
  });
  // @-mention a folder: the agent gets its sizes from the cached scan, so a
  // conversation about disk usage never needs its own rescan.
  const ago = (t: number) => {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
  };
  const tildeP = (p: string) => (p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);
  bb.ui.registerMentionProvider({
    id: "folder",
    label: "Disk Usage",
    async search({ query }) {
      await syncFromCache();
      if (!state.root) return [];
      const q = query.trim();
      if (q.startsWith("/") || q.startsWith("~")) {
        const p = path.resolve(q.replace(/^~(?=$|\/)/, home));
        const v = await call<ViewNode>({ cmd: "view", path: p, depth: 0, min_frac: 0 }).catch(() => null);
        return v ? [{ id: p, title: tildeP(p), subtitle: fmtBytes(v.size) }] : [];
      }
      const v = await call<ViewNode>({ cmd: "view", path: state.root, depth: 2, min_frac: 0.002 });
      const rows: ViewNode[] = [v];
      for (const c of v.children ?? []) {
        rows.push(c);
        for (const g of c.children ?? []) rows.push(g);
      }
      return rows
        .filter((n) => n.kind === "dir" && (!q || n.path.toLowerCase().includes(q.toLowerCase())))
        .sort((a, b) => b.size - a.size)
        .slice(0, 12)
        .map((n) => ({ id: n.path, title: tildeP(n.path), subtitle: fmtBytes(n.size) }));
    },
    async resolve(p) {
      await syncFromCache();
      if (!state.root) return { context: "Disk Usage: no scan yet." };
      const v = await call<ViewNode>({ cmd: "view", path: p, depth: 3, min_frac: 0.01 });
      const top = await call<{ files: { path: string; size: number }[] }>({ cmd: "top", path: p, limit: 15 });
      const inSet = suggestions().filter((i) => i.status === "open" && (i.path === p || i.path.startsWith(p + "/")));
      return {
        context: [
          `The user attached ${tildeP(p)} from the Disk Usage panel. Sizes come from the cached scan of ${tildeP(state.root)} (${ago(v.scannedAt ?? 0)}); use them as-is and do not rescan unless the user asks. disk_usage_view reads deeper levels from the same cache.`,
          outline(v),
          top.files.length ? `Largest files:\n${top.files.map((f) => `${fmtBytes(f.size).padStart(9)}  ${f.path}`).join("\n")}` : "",
          inSet.length ? `Already in the delete set:\n${inSet.map((i) => `${fmtBytes(i.size).padStart(9)}  ${i.path}`).join("\n")}` : "",
          "To propose removals, add them to the user's delete set with disk_usage_suggest; the user removes them from the panel.",
        ]
          .filter(Boolean)
          .join("\n\n"),
      };
    },
  });

  // `bb disk-usage show|refresh|clear|list …` runs the cached diskscan CLI.
  bb.cli.register({
    name: "disk-usage",
    summary: "Disk usage from a cached scan (show, refresh, clear, list); shares the Disk Usage panel's scan",
    commands: [
      { name: "show", summary: "Largest folders/files under a path from the cache", usage: "bb disk-usage show [PATH] [--depth N] [--top N] [--json]" },
      { name: "refresh", summary: "Rescan a folder and update the cache", usage: "bb disk-usage refresh [PATH]" },
      { name: "clear", summary: "Delete cached scans", usage: "bb disk-usage clear [PATH | --all]" },
      { name: "list", summary: "List cached scans", usage: "bb disk-usage list" },
    ],
    async run(argv) {
      const args = argv.filter((a) => a !== "--allow"); // allowing guarded folders is the human's call, from the panel
      return new Promise((resolve) =>
        execFile(binary(), args.length ? args : ["help"], { maxBuffer: 32 << 20, env: { ...process.env, HOME: home } }, (err, stdout, stderr) => {
          resolve({ exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr });
          if (args[0] === "refresh" || args[0] === "clear") syncFromCache().then(publish);
        }),
      );
    },
  });
  bb.agents.configure(() => ({ tools: ["disk_usage_scan", "disk_usage_view", "disk_usage_suggest"], skills: [] }));
}
