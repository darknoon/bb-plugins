import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { annotate, fmtBytes, machineIdFile, outline, type ViewNode } from "./model";
import { createEngine, machineStateSchema, type MachineState } from "./engine";
import { hostContract, hostSignals } from "./host-contract";

export type { Expect, Progress } from "./engine";

const machineSchema = z.object({ id: z.string(), name: z.string(), local: z.boolean(), connected: z.boolean(), laptop: z.boolean() });
const stateSchema = machineStateSchema.extend({
  /** The machine this state describes. */
  host: z.string(),
  /** Every machine bb is connected to; the local one runs the scanner in this server. */
  machines: z.array(machineSchema),
  /** The delete-set run in progress (or the last one, until dismissed). */
  job: z
    .object({
      host: z.string(),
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
export type Machine = z.infer<typeof machineSchema>;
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
/** Which machine a call is about; omitted means the bb server's own machine. */
const H = { host: z.string().nullish() };

export const contract = defineRpcContract({
  state: { input: z.object(H), output: stateSchema },
  scan: { input: z.object({ ...H, root: z.string().min(1) }), output: ok },
  /** Show a folder: switch to its saved scan if there is one, else scan it. */
  open: { input: z.object({ ...H, root: z.string().min(1) }), output: ok },
  cancel: { input: z.object(H), output: ok },
  allow: { input: z.object({ ...H, path: z.string() }), output: ok },
  forget: { input: z.object({ ...H, path: z.string() }), output: ok },
  view: { input: z.object({ ...H, path: z.string(), depth: z.number().int().min(1).max(6) }), output: viewNode },
  suggestions: { input: z.object(H), output: z.array(suggestionSchema) },
  add: { input: z.object({ ...H, path: z.string(), reason: z.string().max(500).optional() }), output: ok },
  dismiss: { input: z.object({ id: z.string() }), output: ok },
  clear: { input: z.object(H), output: ok },
  run: { input: z.object({ ...H, mode: z.enum(["trash", "delete"]) }), output: ok },
  stopRun: { input: z.null(), output: ok },
});

const here = path.dirname(fileURLToPath(import.meta.url));
/** The compiled Rust core for a platform, next to dist/ or the sources. */
function binaryFor(platform: string, arch: string): string {
  const name = platform === "darwin" && arch === "arm64" ? "diskscan" : platform === "linux" && arch === "x64" ? "diskscan-linux-x64" : null;
  if (!name) throw Error(`No Disk Usage scanner build for ${platform}/${arch}`);
  for (const c of [path.join(here, "..", "bin", name), path.join(here, "bin", name)]) if (existsSync(c)) return c;
  throw Error(`Scanner build bin/${name} missing: see plugins/disk-usage/README.md`);
}
const binary = () => binaryFor(process.platform, process.arch);

/** Calls one machine's scanner, here or through its host entry. */
type MachineApi = {
  state(): Promise<MachineState>;
  scan(root: string, by?: string): Promise<string>;
  open(root: string): Promise<void>;
  cancel(): Promise<void>;
  allow(p: string): Promise<void>;
  forget(p: string): Promise<void>;
  view(p: string, depth: number, minFrac: number): Promise<ViewNode>;
  top(p: string, limit: number): Promise<{ files: { path: string; size: number }[] }>;
  measure(p: string): Promise<number>;
  exists(paths: string[]): Promise<boolean[]>;
  remove(p: string, mode: "trash" | "delete"): Promise<number>;
};

export default function diskUsage(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE suggestions(id TEXT PRIMARY KEY, path TEXT NOT NULL, size INTEGER NOT NULL, reason TEXT NOT NULL,
       threadId TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL)`,
    `CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  ]);
  // Added after the first release; migrate() does not re-run on existing databases here.
  const cols = (db.prepare("PRAGMA table_info(suggestions)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("error")) db.exec("ALTER TABLE suggestions ADD COLUMN error TEXT");
  /** '' is the bb server's own machine. */
  if (!cols.includes("host")) db.exec("ALTER TABLE suggestions ADD COLUMN host TEXT NOT NULL DEFAULT ''");
  const getSetting = <T>(k: string, d: T): T => {
    const r = db.prepare("SELECT value FROM settings WHERE key=?").get(k) as { value: string } | undefined;
    return r ? JSON.parse(r.value) : d;
  };
  const setSetting = (k: string, v: unknown) =>
    db.prepare("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, JSON.stringify(v));

  const home = os.homedir();
  const publish = () => bb.realtime.publish("state", {});

  // ---- this machine ---------------------------------------------------------
  const engine = createEngine({
    binary,
    home,
    settings: { get: getSetting, set: setSetting },
    log: bb.log,
    onChange(scanned) {
      if (scanned) markGone(LOCAL);
      publish();
    },
  });
  engine.start();
  bb.onDispose(() => engine.dispose());
  const LOCAL = "";
  const local: MachineApi = {
    state: () => engine.getState(),
    scan: (r, by) => engine.scan(r, by),
    open: (r) => engine.open(r),
    cancel: () => engine.cancel(),
    allow: (p) => engine.allow(p),
    forget: async (p) => engine.forget(p),
    view: (p, d, f) => engine.view(p, d, f),
    top: (p, l) => engine.top(p, l),
    measure: (p) => engine.measure(p),
    exists: async (ps) => engine.exists(ps),
    remove: (p, m) => engine.remove(p, m),
  };

  // ---- other machines, through the host entry --------------------------------
  // A random id in this machine's cache folder tells which host entry runs here.
  const idFile = machineIdFile(home);
  let token = "";
  try {
    token = readFileSync(idFile, "utf8").trim();
  } catch {}
  if (!token) {
    token = randomUUID();
    mkdirSync(path.dirname(idFile), { recursive: true });
    writeFileSync(idFile, token);
  }
  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });
  /** Per host: "local" when it is this machine, else the scanner sha it holds. */
  const known = new Map<string, "local" | string>();
  const shas = new Map<string, string>();
  const shaOf = (file: string) => {
    if (!shas.has(file)) shas.set(file, createHash("sha256").update(readFileSync(file)).digest("hex"));
    return shas.get(file)!;
  };
  /** Learn who a host is and make sure it has this plugin's scanner build. */
  async function prepare(hostId: string): Promise<"local" | "remote"> {
    const k = known.get(hostId);
    if (k) return k === "local" ? "local" : "remote";
    const id = await host.call("ident", null, { hostId, timeoutMs: 10_000 });
    if (id.token === token) return known.set(hostId, "local"), "local";
    const file = binaryFor(id.platform, id.arch);
    const sha = shaOf(file);
    if (id.binSha !== sha) {
      const bytes = readFileSync(file);
      const CHUNK = 256 << 10;
      bb.log.info(`Installing the scanner on ${hostId} (${id.platform}/${id.arch})`);
      for (let off = 0; off < bytes.length; off += CHUNK)
        await host.call(
          "install",
          { sha, offset: off, data: bytes.subarray(off, off + CHUNK).toString("base64"), done: off + CHUNK >= bytes.length },
          { hostId, timeoutMs: 60_000 },
        );
    }
    known.set(hostId, sha);
    return "remote";
  }
  host.experimental_onWorkerExit(({ hostId }) => {
    if (known.get(hostId) !== "local") known.delete(hostId);
  });
  host.experimental_onSignal("changed", ({ hostId, payload }) => {
    if (payload.scanned) markGone(hostId).catch(() => {});
    publish();
  });
  function remote(hostId: string): MachineApi {
    const c = async <M extends keyof typeof hostContract & string>(m: M, input: any, timeoutMs = 30_000): Promise<any> => {
      try {
        return await host.call(m, input, { hostId, timeoutMs });
      } catch (e) {
        // The host lost its copy (plugin data reset): install again and retry once.
        if (!/not installed/.test(String((e as Error).message))) throw e;
        known.delete(hostId);
        await prepare(hostId);
        return host.call(m, input, { hostId, timeoutMs });
      }
    };
    return {
      state: () => c("state", null),
      scan: async (root, by) => (await c("scan", { root, by })).root,
      open: async (root) => void (await c("open", { root })),
      cancel: async () => void (await c("cancel", null)),
      allow: async (p) => void (await c("allow", { path: p })),
      forget: async (p) => void (await c("forget", { path: p })),
      view: (p, depth, minFrac) => c("view", { path: p, depth, minFrac }),
      top: (p, limit) => c("top", { path: p, limit }),
      measure: (p) => c("measure", { path: p }),
      exists: (paths) => c("exists", { paths }),
      remove: (p, mode) => c("remove", { path: p, mode }, 30 * 60_000),
    };
  }
  /** The machine a call is about: '' or the server's own host id means here. */
  async function machine(hostId: string | null | undefined): Promise<{ key: string; m: MachineApi }> {
    if (!hostId || hostId === LOCAL) return { key: LOCAL, m: local };
    if ((await prepare(hostId)) === "local") return { key: LOCAL, m: local };
    return { key: hostId, m: remote(hostId) };
  }

  /** Connected machines, the local one marked (found by its host entry's id). */
  let machinesAt = 0;
  let machinesCache: Machine[] = [];
  async function machines(): Promise<Machine[]> {
    if (Date.now() - machinesAt < 30_000) return machinesCache;
    let hosts: { id: string; name: string; status: string; kind?: string }[] = [];
    try {
      hosts = (await bb.sdk.hosts.list()) as typeof hosts;
    } catch (e) {
      bb.log.warn(`machine list unavailable: ${e}`);
    }
    const out: Machine[] = [];
    for (const h of hosts) {
      const connected = h.status === "connected";
      let isLocal = known.get(h.id) === "local";
      if (!known.has(h.id) && connected)
        isLocal = await host
          .call("ident", null, { hostId: h.id, timeoutMs: 5000 })
          .then((i) => i.token === token && (known.set(h.id, "local"), true))
          .catch(() => false);
      out.push({ id: isLocal ? LOCAL : h.id, name: h.name, local: isLocal, connected, laptop: h.kind === "laptop" });
    }
    if (!out.some((m) => m.local)) out.unshift({ id: LOCAL, name: os.hostname().replace(/\.local$/, ""), local: true, connected: true, laptop: false });
    out.sort((a, b) => Number(b.local) - Number(a.local));
    machinesCache = out;
    machinesAt = Date.now();
    return out;
  }
  const machineName = async (key: string) => (await machines()).find((m) => m.id === key)?.name ?? key;
  /** Agents name a machine; match it to a host id. */
  async function machineByName(name: string | undefined): Promise<string> {
    if (!name) return LOCAL;
    const all = await machines();
    const m = all.find((x) => x.id === name || x.name.toLowerCase() === name.toLowerCase());
    if (!m) throw Error(`No machine "${name}". Machines: ${all.map((x) => x.name).join(", ")}`);
    return m.id;
  }

  // ---- bb folder titles: thread-storage/<thread> and thread workspaces get the thread's title.
  // Only this plugin knows about bb; the Rust core just reports paths.
  let titles = new Map<string, Map<string, { title: string; threadId: string }>>();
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
    const byEnv = new Map<string, (typeof threads)[number]>();
    for (const t of threads) {
      const prev = t.environmentId ? byEnv.get(t.environmentId) : undefined;
      if (t.environmentId && name(t) && (!prev || t.updatedAt > prev.updatedAt)) byEnv.set(t.environmentId, t);
    }
    const next = new Map<string, Map<string, { title: string; threadId: string }>>();
    const put = (key: string, p: string, v: { title: string; threadId: string }) => {
      if (!next.has(key)) next.set(key, new Map());
      next.get(key)!.set(p, v);
    };
    for (let offset = 0; ; offset += 200) {
      const page = await bb.sdk.environments.list({ limit: 200, offset });
      for (const e of page) {
        // Project checkouts keep their folder name; per-thread workspaces get the thread title.
        if (!e.isWorktree && e.workspaceProvisionType !== "personal") continue;
        const t = byEnv.get(e.id);
        const key = known.get(e.hostId) === "local" ? LOCAL : e.hostId;
        if (t && e.path) put(key, e.path, { title: name(t), threadId: t.id });
      }
      if (page.length < 200) break;
    }
    const storage = process.env.BB_THREAD_STORAGE ? path.dirname(process.env.BB_THREAD_STORAGE) : path.join(home, ".bb", "thread-storage");
    for (const t of threads) if (name(t)) put(LOCAL, path.join(storage, t.id), { title: name(t), threadId: t.id });
    titles = next;
    titlesAt = Date.now();
  }
  /** Titles at most two minutes old; a refresh never blocks a view for long. */
  async function freshTitles(key: string) {
    if (Date.now() - titlesAt > 120_000 && !titlesJob)
      titlesJob = machines()
        .then(loadTitles)
        .catch((e) => console.warn("disk-usage: thread titles unavailable", e))
        .finally(() => (titlesJob = null));
    if (titlesJob && titlesAt === 0) await Promise.race([titlesJob, new Promise((r) => setTimeout(r, 3000))]);
    return titles.get(key) ?? new Map();
  }

  // ---- delete set ------------------------------------------------------------
  const suggestions = (key: string) =>
    db
      .prepare(
        "SELECT * FROM suggestions WHERE host=? ORDER BY status IN ('open','queued','removing') DESC, CASE WHEN status IN ('open','queued','removing') THEN size END DESC, at DESC LIMIT 500",
      )
      .all(key) as Suggestion[];
  const setItem = (id: string, status: Suggestion["status"], error: string | null = null) =>
    db.prepare("UPDATE suggestions SET status=?, error=? WHERE id=?").run(status, error, id);
  // A run interrupted by a restart leaves items queued; put them back in the set.
  db.prepare("UPDATE suggestions SET status='open' WHERE status IN ('queued','removing')").run();

  /** Add to the delete set (agents and the human both use this). */
  async function addToSet(key: string, m: MachineApi, p: string, reason: string, threadId: string): Promise<string> {
    const size = await m.measure(p);
    const dup = db.prepare("SELECT id FROM suggestions WHERE host=? AND path=? AND status='open'").get(key, p) as { id: string } | undefined;
    if (dup) db.prepare("UPDATE suggestions SET reason=?, size=?, threadId=?, at=? WHERE id=?").run(reason, size, threadId, Date.now(), dup.id);
    else
      db.prepare("INSERT INTO suggestions(id,path,size,reason,threadId,at,status,host) VALUES(?,?,?,?,?,?,?,?)").run(
        randomUUID(),
        p,
        size,
        reason,
        threadId,
        Date.now(),
        "open",
        key,
      );
    publish();
    return fmtBytes(size);
  }

  let job: State["job"] = null;
  let stopRequested = false;
  /** Work through one machine's delete set one item at a time, publishing progress. */
  async function runSet(key: string, m: MachineApi, mode: "trash" | "delete") {
    // Parents first, so a child inside a removed folder is simply "gone".
    const items = suggestions(key)
      .filter((i) => i.status === "open")
      .sort((a, b) => a.path.length - b.path.length);
    for (const i of items) setItem(i.id, "queued");
    stopRequested = false;
    const j: NonNullable<State["job"]> = (job = { host: key, mode, total: items.length, done: 0, failed: 0, freed: 0, bytes: items.reduce((t, i) => t + i.size, 0), current: null, running: true });
    publish();
    for (const i of items) {
      if (stopRequested) {
        setItem(i.id, "open");
        continue;
      }
      j.current = i.path;
      setItem(i.id, "removing");
      publish();
      try {
        if (!(await m.exists([i.path]))[0]) setItem(i.id, "gone");
        else {
          j.freed += await m.remove(i.path, mode);
          setItem(i.id, mode === "trash" ? "trashed" : "deleted");
        }
      } catch (e) {
        j.failed++;
        setItem(i.id, "failed", String((e as Error).message ?? e));
      }
      j.done++;
      publish();
    }
    j.current = null;
    j.running = false;
    if (key === LOCAL) engine.save();
    publish();
  }

  /** After a fresh scan, close suggestions whose path no longer exists. */
  async function markGone(key: string) {
    const open = suggestions(key).filter((s) => s.status === "open");
    if (!open.length) return;
    const m = key === LOCAL ? local : remote(key);
    const there = await m.exists(open.map((s) => s.path));
    open.forEach((s, i) => there[i] || db.prepare("UPDATE suggestions SET status='gone' WHERE id=? AND status='open'").run(s.id));
    publish();
  }

  // ---- RPC (UI only; the destructive `remove` is never exposed to agents) -
  bb.rpc.register(contract, {
    async state({ host: h }) {
      const all = await machines();
      const { key, m } = await machine(h);
      const st = await m.state();
      return { ...st, host: key, machines: all, job: job?.host === key ? job : null };
    },
    async scan({ host: h, root }) {
      await (await machine(h)).m.scan(root);
      return { ok: true };
    },
    async open({ host: h, root }) {
      await (await machine(h)).m.open(root);
      return { ok: true };
    },
    async cancel({ host: h }) {
      await (await machine(h)).m.cancel();
      return { ok: true };
    },
    async allow({ host: h, path: p }) {
      await (await machine(h)).m.allow(p);
      return { ok: true };
    },
    async forget({ host: h, path: p }) {
      await (await machine(h)).m.forget(p);
      return { ok: true };
    },
    async view({ host: h, path: p, depth }) {
      const { key, m } = await machine(h);
      return annotate(await m.view(p, depth, 0.004), await freshTitles(key));
    },
    async suggestions({ host: h }) {
      return suggestions((await machine(h)).key);
    },
    async add({ host: h, path: p, reason }) {
      const { key, m } = await machine(h);
      const size = await addToSet(key, m, p, reason?.trim() || "Added by you", "");
      return { ok: true, message: `Added to delete set (${size})` };
    },
    dismiss({ id }) {
      db.prepare("UPDATE suggestions SET status='dismissed' WHERE id=? AND status IN ('open','failed')").run(id);
      publish();
      return { ok: true };
    },
    async clear({ host: h }) {
      const { key } = await machine(h);
      db.prepare("UPDATE suggestions SET status='dismissed' WHERE host=? AND status IN ('open','failed')").run(key);
      if (job && job.host === key && !job.running) job = null;
      publish();
      return { ok: true };
    },
    async run({ host: h, mode }) {
      if (job?.running) throw Error("Already removing a delete set");
      const { key, m } = await machine(h);
      runSet(key, m, mode).catch((e) => bb.log.warn(`delete set run failed: ${e}`));
      return { ok: true };
    },
    stopRun() {
      stopRequested = true;
      return { ok: true };
    },
  });

  // ---- agent tools: read the scan and suggest, never delete --------------
  const machineParam = z.string().optional().describe("Machine name from bb's machine list. Default: the bb server's machine.");
  const on = async (key: string) => (key === LOCAL ? "" : ` on ${await machineName(key)}`);
  bb.agents.registerTool({
    name: "disk_usage_scan",
    description:
      "Start a Disk Usage scan of a folder (default: home) on any connected bb machine. Privacy-protected macOS folders (Photos, Messages, Mail, Desktop, Documents, Downloads, app containers…) are skipped; only the human can allow them from the Disk Usage panel. Returns immediately; poll disk_usage_view until the scan is done.",
    presentation: { label: { pending: "Starting disk scan", completed: "Started disk scan" } },
    parameters: z.object({ root: z.string().optional().describe("Absolute folder to scan; ~ allowed. Default: home."), machine: machineParam }),
    async execute({ root, machine: name }, ctx) {
      const { key, m } = await machine(await machineByName(name));
      const r = await m.scan(root ?? "~", `agent thread ${ctx.threadId}`);
      return `Scanning ${r}${await on(key)}. The human can watch progress in the Disk Usage panel.`;
    },
  });
  bb.agents.registerTool({
    name: "disk_usage_view",
    description:
      "Show the largest folders and files under a path from the latest Disk Usage scan of a machine, as an indented outline with sizes. Skipped folders were not read (privacy-protected or other volumes).",
    presentation: { label: { pending: "Reading disk usage", completed: "Read disk usage" } },
    parameters: z.object({
      path: z.string().optional().describe("Absolute path inside the scan. Default: scan root."),
      depth: z.number().int().min(1).max(4).optional().describe("Levels to expand (default 2)."),
      largestFiles: z.number().int().min(0).max(200).optional().describe("Also list this many largest individual files (≥256 KB) under the path."),
      machine: machineParam,
    }),
    async execute({ path: p, depth, largestFiles, machine: name }) {
      const { key, m } = await machine(await machineByName(name));
      const st = await m.state();
      if (st.phase === "scanning")
        return `Scan of ${st.scanning}${await on(key)} still running: ${st.progress ? `${st.progress.files} files, ${fmtBytes(st.progress.bytes)} so far` : "starting"}. Try again shortly.`;
      if (!st.root) throw Error("No disk scan yet. Ask the human to open Disk Usage in the bb sidebar and press Scan, or call disk_usage_scan.");
      const target = p ?? st.root;
      const v = annotate(await m.view(target, depth ?? 2, 0.01), await freshTitles(key));
      let text = `Scan of ${st.root}${await on(key)} from ${new Date(v.scannedAt ?? 0).toISOString()}:\n${outline(v)}`;
      if (largestFiles) {
        const top = await m.top(target, largestFiles);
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
      machine: machineParam,
    }),
    async execute({ items, machine: name }, ctx) {
      const { key, m } = await machine(await machineByName(name));
      const out: string[] = [];
      for (const it of items) {
        try {
          out.push(`added ${it.path} (${await addToSet(key, m, it.path, it.reason, ctx.threadId)})`);
        } catch (e) {
          out.push(`skipped ${it.path}: ${(e as Error).message}`);
        }
      }
      publish();
      return out.join("\n") + `\nThe human reviews the delete set${await on(key)} in the Disk Usage panel.`;
    },
  });
  // @-mention a folder: the agent gets its sizes from the cached scan, so a
  // conversation about disk usage never needs its own rescan. Mention ids are
  // a path here, or "<host id>:<path>" on another machine.
  const ago = (t: number) => {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
  };
  const tildeP = (p: string, h = home) => (p === h ? "~" : p.startsWith(h + "/") ? "~" + p.slice(h.length) : p);
  bb.ui.registerMentionProvider({
    id: "folder",
    label: "Disk Usage",
    async search({ query }) {
      const st = await engine.getState();
      if (!st.root) return [];
      const q = query.trim();
      if (q.startsWith("/") || q.startsWith("~")) {
        const p = path.resolve(q.replace(/^~(?=$|\/)/, home));
        const v = await engine.view(p, 0, 0).catch(() => null);
        return v ? [{ id: p, title: tildeP(p), subtitle: fmtBytes(v.size) }] : [];
      }
      const v = await engine.view(st.root, 2, 0.002);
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
    async resolve(id) {
      const i = id.indexOf(":/");
      const { key, m } = await machine(i > 0 ? id.slice(0, i) : LOCAL);
      const p = i > 0 ? id.slice(i + 1) : id;
      const st = await m.state();
      if (!st.root) return { context: "Disk Usage: no scan yet." };
      const where = await on(key);
      const v = await m.view(p, 3, 0.01);
      const top = await m.top(p, 15);
      const inSet = suggestions(key).filter((s) => s.status === "open" && (s.path === p || s.path.startsWith(p + "/")));
      const mArg = key === LOCAL ? "" : ` (pass machine: "${await machineName(key)}")`;
      return {
        context: [
          `The user attached ${tildeP(p, st.home)}${where} from the Disk Usage panel. Sizes come from the cached scan of ${tildeP(st.root, st.home)} (${ago(v.scannedAt ?? 0)}); use them as-is and do not rescan unless the user asks. disk_usage_view${mArg} reads deeper levels from the same cache.`,
          outline(v),
          top.files.length ? `Largest files:\n${top.files.map((f) => `${fmtBytes(f.size).padStart(9)}  ${f.path}`).join("\n")}` : "",
          inSet.length ? `Already in the delete set:\n${inSet.map((s) => `${fmtBytes(s.size).padStart(9)}  ${s.path}`).join("\n")}` : "",
          `To propose removals, add them to the user's delete set with disk_usage_suggest${mArg}; the user removes them from the panel.`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      };
    },
  });

  // `bb disk-usage show|refresh|clear|list …` runs the cached diskscan CLI on this machine.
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
          if (args[0] === "refresh" || args[0] === "clear") engine.syncFromCache().then(publish);
        }),
      );
    },
  });
  bb.agents.configure(() => ({ tools: ["disk_usage_scan", "disk_usage_view", "disk_usage_suggest"], skills: [] }));
}
