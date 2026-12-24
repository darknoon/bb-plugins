// One machine's scanner: the Rust core as a child process, the scan state and
// the saved scans. The server runs one for its own machine; the host entry
// (host.ts) runs one on every other machine bb is connected to.
import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readdirSync, statSync, statfsSync } from "node:fs";
import { rm, lstat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { cacheFile, checkRemovable, dfUsed, expectScan, fmtBytes, type ViewNode } from "./model";

export const progressSchema = z.object({
  files: z.number(),
  dirs: z.number(),
  bytes: z.number(),
  skipped: z.number(),
  current: z.string().optional(),
  ms: z.number(),
});
/** What a running scan is expected to total, for a progress bar and time left. */
export const expectSchema = z.object({
  /** "disk": the volume's used space right now; "history": the last finished scan of this folder. */
  source: z.enum(["history", "disk"]),
  bytes: z.number(),
  files: z.number().nullable(),
  ms: z.number().nullable(),
});
export type Expect = z.infer<typeof expectSchema>;
export type Progress = z.infer<typeof progressSchema>;
/** One machine's scanner state (the server adds the machine list and the delete-set run). */
export const machineStateSchema = z.object({
  phase: z.enum(["starting", "idle", "scanning", "cancelling", "ready", "error"]),
  root: z.string().nullable(),
  /** Folder being scanned right now (differs from root while grafting a "Scan anyway"). */
  scanning: z.string().nullable(),
  progress: progressSchema.nullable(),
  expect: expectSchema.nullable(),
  last: progressSchema.extend({ root: z.string(), at: z.number(), cancelled: z.boolean() }).nullable(),
  error: z.string().nullable(),
  home: z.string(),
  /** Whether the home folder has a saved scan. */
  homeSaved: z.boolean(),
  /** Privacy-guarded folders are skipped automatically only on macOS hosts. */
  macos: z.boolean(),
  allowed: z.array(z.string()),
  /** Mounted disks: "/" plus anything under /Volumes, with size and free space. */
  disks: z.array(z.object({ path: z.string(), name: z.string(), size: z.number(), free: z.number(), saved: z.boolean() })),
  /** Other folders with a saved scan (not home, not a disk). */
  folders: z.array(z.string()),
});
export type MachineState = z.infer<typeof machineStateSchema>;

export type Settings = { get<T>(k: string, d: T): T; set(k: string, v: unknown): void };
export type EngineOptions = {
  binary: () => string;
  home: string;
  settings: Settings;
  log: { info(m: string): void; warn(m: string): void };
  /** Something on screen changed; `scanned` names a root whose scan just finished. */
  onChange: (scanned?: string) => void;
};

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export function createEngine({ binary, home, settings, log, onChange }: EngineOptions) {
  const state: MachineState = {
    phase: "starting",
    root: null,
    scanning: null,
    progress: null,
    expect: null,
    last: settings.get("last", null),
    error: null,
    home,
    homeSaved: false,
    macos: process.platform === "darwin",
    allowed: settings.get("allowed", [] as string[]),
    disks: [],
    folders: [],
  };
  const norm = (p: string) => path.resolve(p.replace(/^~(?=$|\/)/, home));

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
  /** Installer images and Recovery: nothing on them can be removed. */
  function readOnly(p: string): boolean {
    try {
      accessSync(p, constants.W_OK);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EROFS";
    }
  }
  /** "/" and each writable volume under /Volumes (skips the "Macintosh HD" link to /). */
  function listDisks(): MachineState["disks"] {
    const out: MachineState["disks"] = [];
    const add = (p: string, name: string) => {
      try {
        const fs = statfsSync(p);
        out.push({ path: p, name, size: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize, saved: existsSync(cacheFile(p, home)) });
      } catch {}
    };
    add("/", process.platform === "darwin" ? "Whole Mac" : "Whole disk");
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
          if (st.isDirectory() && st.dev !== volDev && !readOnly(p)) add(p, n);
        } catch {}
      }
    }
    return out;
  }

  // The tree is cached in the same place the `diskscan` CLI uses, so agents'
  // `bb disk-usage show` and the panel share one scan.
  let synced = 0;
  const save = () =>
    state.root
      ? call({ cmd: "save", file: cacheFile(state.root, home) }).then(
          () => (synced = Date.now()),
          (e) => log.warn(`save failed: ${e}`),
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
      settings.set("last", state.last); // so a restart reopens the scan on screen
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
      return log.warn(`diskscan: ${line.slice(0, 200)}`);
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
    let scanned: string | undefined;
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
        settings.set("last", state.last);
        if (!cancelled) settings.set("history", { ...history(), [m.root]: { bytes, files, ms, skipped } });
      }
      if (cancelled) state.phase = state.root ? "ready" : "idle";
      else {
        if (!m.graft) state.root = m.root;
        state.phase = "ready";
        save();
        scanned = m.root;
      }
    }
    lastPublish = Date.now();
    onChange(scanned);
  }

  /** Resolves once the scan shown last time is loaded (or there is none). */
  let ready: Promise<void> = Promise.resolve();
  function start() {
    let bin: string;
    try {
      bin = binary();
    } catch (e) {
      state.phase = "error";
      state.error = String((e as Error).message);
      return onChange();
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
    c.stderr.setEncoding("utf8").on("data", (d: string) => log.warn(`diskscan: ${d.trim()}`));
    c.on("error", (e) => log.warn(`diskscan failed to start: ${e}`));
    c.on("exit", (code) => {
      child = null;
      for (const p of pending.values()) p.reject(Error("Scanner exited"));
      pending.clear();
      if (disposed) return;
      state.phase = "error";
      state.scanning = null;
      state.error = `Scanner exited (code ${code}); restarting`;
      onChange();
      if (restarts++ < 5) setTimeout(start, 1000 * restarts);
    });
    const prev = state.last?.root ?? home;
    ready = existsSync(cacheFile(prev, home))
      ? load(prev)
          .then(() => onChange())
          .catch((e) => {
            log.warn(`could not load saved scan: ${e}`);
            state.phase = "idle";
            onChange();
          })
      : Promise.resolve().then(() => {
          state.phase = "idle";
          onChange();
        });
  }

  const history = () => {
    const h = settings.get<Record<string, { bytes: number; files: number; ms: number; skipped?: number }>>("history", {});
    // Seed from the last scan recorded before history existed.
    if (state.last && !state.last.cancelled && !h[state.last.root]) h[state.last.root] = { bytes: state.last.bytes, files: state.last.files, ms: state.last.ms };
    return h;
  };
  /** Used bytes when `root` is a whole disk, else null. */
  async function diskUsed(root: string): Promise<number | null> {
    try {
      const mac = process.platform === "darwin";
      if (root !== "/") {
        // On macOS every top-level folder can sit on another device than "/" (firmlinks).
        if (mac && path.dirname(root) !== "/Volumes") return null;
        if (statSync(root).dev === statSync(path.dirname(root)).dev) return null;
        // statfs reports the whole APFS container; df knows this volume's own share.
        if (mac) {
          const out = await new Promise<string>((res) => execFile("/bin/df", ["-kP", root], { timeout: 3000 }, (_e, o) => res(String(o))));
          const used = dfUsed(out);
          if (used !== null) return used;
        }
      }
      const fs = statfsSync(root);
      return (fs.blocks - fs.bfree) * fs.bsize;
    } catch {
      return null;
    }
  }

  async function startScan(root: string, graft = false, by = "panel") {
    const r = norm(root);
    log.info(`${graft ? "Scan anyway" : "Scan"} of ${r} started from ${by}`);
    // Claim the state first: a tiny scan can finish before the call below returns.
    const before = { phase: state.phase, scanning: state.scanning, expect: state.expect, progress: state.progress };
    Object.assign(state, { phase: "scanning", scanning: r, expect: null, progress: null });
    onChange();
    try {
      if (!graft) state.expect = expectScan(await diskUsed(r), history()[r]);
      await call({ cmd: "scan", root: r, home, allow: state.allowed, graft });
    } catch (e) {
      Object.assign(state, before);
      onChange();
      throw e;
    }
    return r;
  }

  const trash = (p: string) =>
    new Promise<void>((res, rej) => {
      const [cmd, args] = process.platform === "darwin" ? ["/usr/bin/trash", [p]] : ["gio", ["trash", p]];
      execFile(cmd, args, (err, _o, stderr) =>
        err ? rej(Error((err as NodeJS.ErrnoException).code === "ENOENT" ? "No Trash on this machine; use Delete" : stderr.trim() || err.message)) : res(),
      );
    });

  return {
    state,
    start,
    dispose() {
      disposed = true;
      child?.kill();
    },
    /** State with fresh disk and saved-folder lists. */
    async getState(): Promise<MachineState> {
      await ready;
      await syncFromCache();
      state.homeSaved = existsSync(cacheFile(home, home));
      state.disks = listDisks();
      state.folders = listFolders([home, ...state.disks.map((d) => d.path)]);
      return state;
    },
    async scan(root: string, by?: string) {
      await ready;
      if (state.phase === "scanning" || state.phase === "cancelling") throw Error(`A scan of ${state.scanning} is already running`);
      return startScan(root, false, by);
    },
    /** Show a folder: switch to its saved scan if there is one, else scan it. */
    async open(root: string) {
      await ready;
      const r = norm(root);
      if (state.phase === "scanning" || state.phase === "cancelling") throw Error("A scan is running");
      if (r === state.root) return;
      if (existsSync(cacheFile(r, home))) {
        await load(r);
        log.info(`Switched to saved scan of ${r}`);
        onChange();
        return;
      }
      await startScan(r);
    },
    async cancel() {
      await call({ cmd: "cancel" });
      if (state.phase === "scanning") state.phase = "cancelling";
      onChange();
    },
    async allow(p: string) {
      if (state.phase === "scanning" || state.phase === "cancelling") throw Error("A scan is running");
      if (!state.allowed.includes(p)) state.allowed = [...state.allowed, p];
      settings.set("allowed", state.allowed);
      // Scan just that folder and graft it into the current tree.
      await startScan(p, true);
    },
    forget(p: string) {
      state.allowed = state.allowed.filter((a) => a !== p);
      settings.set("allowed", state.allowed);
      onChange();
    },
    async view(p: string, depth: number, minFrac: number): Promise<ViewNode> {
      await ready;
      await syncFromCache();
      if (!state.root) throw Error("No scan yet");
      return call<ViewNode>({ cmd: "view", path: p, depth, min_frac: minFrac });
    },
    async top(p: string, limit: number) {
      await ready;
      return call<{ files: { path: string; size: number }[] }>({ cmd: "top", path: p, limit });
    },
    /** Size of a removable path in the current scan; throws why it can't be removed. */
    async measure(p: string): Promise<number> {
      await ready;
      if (!state.root) throw Error("No scan yet");
      const bad = checkRemovable(p, state.root, home);
      if (bad) throw Error(bad);
      const v = await call<ViewNode>({ cmd: "view", path: p, depth: 0, min_frac: 0 }).catch(() => null);
      if (!v) throw Error("Not in the current scan");
      return v.size;
    },
    exists: (paths: string[]) => paths.map((p) => existsSync(p)),
    /** Remove one path (Trash or permanent) and drop it from the tree; returns bytes freed. */
    async remove(p: string, mode: "trash" | "delete"): Promise<number> {
      await ready;
      if (!state.root) throw Error("No scan yet");
      const bad = checkRemovable(p, state.root, home);
      if (bad) throw Error(bad);
      await lstat(p);
      if (mode === "trash") await trash(p);
      else await rm(p, { recursive: true, force: false });
      const freed = await call<{ removed: number }>({ cmd: "remove", path: p }).catch(() => ({ removed: 0 }));
      log.info(`${mode === "trash" ? "Trashed" : "Deleted"} ${p} (${fmtBytes(freed.removed)})`);
      return freed.removed;
    },
    save,
    syncFromCache,
  };
}
export type Engine = ReturnType<typeof createEngine>;
