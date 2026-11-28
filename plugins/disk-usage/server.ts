import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { rm, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { cacheFile, checkRemovable, fmtBytes, outline, type ViewNode } from "./model";

const progressSchema = z.object({
  files: z.number(),
  dirs: z.number(),
  bytes: z.number(),
  skipped: z.number(),
  current: z.string().optional(),
  ms: z.number(),
});
export type Progress = z.infer<typeof progressSchema>;
const stateSchema = z.object({
  phase: z.enum(["starting", "idle", "scanning", "cancelling", "ready", "error"]),
  root: z.string().nullable(),
  /** Folder being scanned right now (differs from root while grafting a "Scan anyway"). */
  scanning: z.string().nullable(),
  progress: progressSchema.nullable(),
  last: progressSchema.extend({ root: z.string(), at: z.number(), cancelled: z.boolean() }).nullable(),
  error: z.string().nullable(),
  home: z.string(),
  /** Privacy-guarded folders are skipped automatically only on macOS hosts. */
  macos: z.boolean(),
  allowed: z.array(z.string()),
});
export type State = z.infer<typeof stateSchema>;
const suggestionSchema = z.object({
  id: z.string(),
  path: z.string(),
  size: z.number(),
  reason: z.string(),
  threadId: z.string(),
  at: z.number(),
  status: z.enum(["open", "trashed", "deleted", "dismissed", "gone"]),
});
export type Suggestion = z.infer<typeof suggestionSchema>;
const ok = z.object({ ok: z.boolean(), message: z.string().optional() });
const viewNode: z.ZodType<ViewNode> = z.any();

export const contract = defineRpcContract({
  state: { input: z.null(), output: stateSchema },
  scan: { input: z.object({ root: z.string().min(1) }), output: ok },
  cancel: { input: z.null(), output: ok },
  allow: { input: z.object({ path: z.string() }), output: ok },
  forget: { input: z.object({ path: z.string() }), output: ok },
  view: { input: z.object({ path: z.string(), depth: z.number().int().min(1).max(6) }), output: viewNode },
  suggestions: { input: z.null(), output: z.array(suggestionSchema) },
  dismiss: { input: z.object({ id: z.string() }), output: ok },
  remove: { input: z.object({ path: z.string(), mode: z.enum(["trash", "delete"]) }), output: ok },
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
  const getSetting = <T>(k: string, d: T): T => {
    const r = db.prepare("SELECT value FROM settings WHERE key=?").get(k) as { value: string } | undefined;
    return r ? JSON.parse(r.value) : d;
  };
  const setSetting = (k: string, v: unknown) =>
    db.prepare("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, JSON.stringify(v));

  const home = os.homedir();
  const state: State = {
    phase: "starting",
    root: null,
    scanning: null,
    progress: null,
    last: getSetting("last", null),
    error: null,
    home,
    macos: process.platform === "darwin",
    allowed: getSetting("allowed", [] as string[]),
  };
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
    const s = await call<{ root: string }>({ cmd: "load", file: cacheFile(root, home) });
    synced = Date.now();
    state.root = s.root;
    state.phase = "ready";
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
      if (!m.graft) {
        state.last = { root: m.root, files, dirs, bytes, skipped, ms, cancelled, at: Date.now() };
        setSetting("last", state.last);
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
    db.prepare("SELECT * FROM suggestions ORDER BY status='open' DESC, size DESC, at DESC LIMIT 500").all() as Suggestion[];
  const setStatus = (where: string, status: Suggestion["status"], ...args: unknown[]) =>
    db.prepare(`UPDATE suggestions SET status=? WHERE status='open' AND ${where}`).run(status, ...args);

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

  async function startScan(root: string, graft = false) {
    const norm = path.resolve(root.replace(/^~(?=$|\/)/, home));
    await call({ cmd: "scan", root: norm, home, allow: state.allowed, graft });
    state.phase = "scanning";
    state.scanning = norm;
    publish();
    return norm;
  }

  // ---- RPC (UI only; the destructive `remove` is never exposed to agents) -
  bb.rpc.register(contract, {
    async state() {
      await syncFromCache();
      return state;
    },
    async scan({ root }) {
      await startScan(root);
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
    view: ({ path: p, depth }) => call<ViewNode>({ cmd: "view", path: p, depth, min_frac: 0.004 }),
    suggestions: () => suggestions(),
    dismiss({ id }) {
      setStatus("id=?", "dismissed", id);
      publish();
      return { ok: true };
    },
    async remove({ path: p, mode }) {
      if (!state.root) throw Error("No scan yet");
      const bad = checkRemovable(p, state.root, home);
      if (bad) throw Error(bad);
      await lstat(p); // throws if already gone
      if (mode === "trash")
        await new Promise<void>((res, rej) =>
          execFile("/usr/bin/trash", [p], (err, _o, stderr) => (err ? rej(Error(stderr.trim() || err.message)) : res())),
        );
      else await rm(p, { recursive: true, force: false });
      const freed = await call<{ removed: number }>({ cmd: "remove", path: p }).catch(() => ({ removed: 0 }));
      setStatus("(path=? OR path LIKE ?)", mode === "trash" ? "trashed" : "deleted", p, p + "/%");
      save();
      bb.log.info(`${mode === "trash" ? "Trashed" : "Deleted"} ${p} (${fmtBytes(freed.removed)})`);
      publish();
      return { ok: true, message: `${mode === "trash" ? "Moved to Trash" : "Deleted"}: ${fmtBytes(freed.removed)}` };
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
    async execute({ root }) {
      if (state.phase === "scanning") return `A scan of ${state.scanning} is already running.`;
      const r = await startScan(root ?? home);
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
      const v = await call<ViewNode>({ cmd: "view", path: target, depth: depth ?? 2, min_frac: 0.01 });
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
      "Suggest files or folders the human could delete to free space. They appear in the Disk Usage panel where the human reviews them and moves them to Trash or deletes them. You cannot delete anything yourself. Give a specific reason (what it is, why it is safe, how to regenerate it).",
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
        const bad = checkRemovable(it.path, state.root!, home);
        const size = bad ? null : await sizeOf(it.path);
        if (bad || size === null) {
          out.push(`skipped ${it.path}: ${bad ?? "not in the current scan"}`);
          continue;
        }
        const dup = db.prepare("SELECT id FROM suggestions WHERE path=? AND status='open'").get(it.path) as { id: string } | undefined;
        if (dup) db.prepare("UPDATE suggestions SET reason=?, size=?, threadId=?, at=? WHERE id=?").run(it.reason, size, ctx.threadId, Date.now(), dup.id);
        else
          db.prepare("INSERT INTO suggestions VALUES(?,?,?,?,?,?,?)").run(randomUUID(), it.path, size, it.reason, ctx.threadId, Date.now(), "open");
        out.push(`suggested ${it.path} (${fmtBytes(size)})`);
      }
      publish();
      return out.join("\n") + "\nThe human acts on these in the Disk Usage panel.";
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
