// Disk Usage on a machine other than the bb server's: bb runs this entry in
// the machine's daemon. The server pushes the scanner binary for this
// platform (install), then drives the same engine the server uses locally.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { experimental_defineHostEntry, type ExperimentalHostRpcContext } from "@get-bb/plugin-sdk/host";
import { createEngine, type Engine } from "./engine";
import { hostContract, hostSignals } from "./host-contract";
import { machineIdFile } from "./model";

const home = os.homedir();
let engine: Engine | null = null;
let lease: { dispose(): Promise<void> } | null = null;
let binSha: { mtime: number; sha: string } | null = null;

const ok = { ok: true };
type Ctx = ExperimentalHostRpcContext<typeof hostSignals>;

function paths(ctx: Ctx) {
  const dir = ctx.experimental_paths.dataDir;
  mkdirSync(dir, { recursive: true });
  return { dir, bin: path.join(dir, "diskscan"), settings: path.join(dir, "settings.json") };
}

/** The call being handled now; a worker lease can only be taken inside one. */
let current: Ctx | null = null;

function get(ctx: Ctx): Engine {
  current = ctx;
  if (engine) return engine;
  const p = paths(ctx);
  if (!existsSync(p.bin)) throw Error("Scanner not installed on this machine yet");
  const read = (): Record<string, unknown> => {
    try {
      return JSON.parse(readFileSync(p.settings, "utf8"));
    } catch {
      return {};
    }
  };
  const e = createEngine({
    binary: () => p.bin,
    home,
    settings: {
      get: <T>(k: string, d: T) => (k in read() ? (read()[k] as T) : d),
      set: (k, v) => writeFileSync(p.settings, JSON.stringify({ ...read(), [k]: v })),
    },
    log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
    onChange(scanned) {
      // Keep the worker (and the tree in the scanner's memory) alive while a scan runs.
      const busy = e.state.phase === "scanning" || e.state.phase === "cancelling";
      if (busy && !lease)
        try {
          lease = current!.experimental_retainWorker();
        } catch (err) {
          console.warn(`disk-usage: could not keep the worker alive during the scan: ${err}`);
        }
      if (!busy && lease) lease.dispose().catch(() => {}), (lease = null);
      (current ?? ctx).experimental_emitSignal("changed", { scanned: scanned ?? null }).catch((err) => console.warn(`disk-usage: signal failed: ${err}`));
    },
  });
  engine = e;
  e.start();
  return e;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    ident(_i, ctx) {
      const { bin } = paths(ctx);
      let sha: string | null = null;
      if (existsSync(bin)) {
        const mtime = statSync(bin).mtimeMs;
        if (binSha?.mtime !== mtime) binSha = { mtime, sha: createHash("sha256").update(readFileSync(bin)).digest("hex") };
        sha = binSha.sha;
      }
      let token: string | null = null;
      try {
        token = readFileSync(machineIdFile(home), "utf8").trim();
      } catch {}
      return { token, platform: process.platform, arch: process.arch, binSha: sha };
    },
    install({ sha, offset, data, done }, ctx) {
      const { bin } = paths(ctx);
      const tmp = bin + ".part";
      if (offset === 0) writeFileSync(tmp, Buffer.from(data, "base64"));
      else {
        if (!existsSync(tmp) || statSync(tmp).size !== offset) throw Error("Install chunk out of order");
        appendFileSync(tmp, Buffer.from(data, "base64"));
      }
      if (done) {
        const got = createHash("sha256").update(readFileSync(tmp)).digest("hex");
        if (got !== sha) throw Error(`Scanner download corrupt (sha ${got.slice(0, 12)})`);
        chmodSync(tmp, 0o755);
        engine?.dispose();
        engine = null;
        renameSync(tmp, bin);
      }
      return ok;
    },
    state: (_i, ctx) => get(ctx).getState(),
    scan: async ({ root, by }, ctx) => ({ root: await get(ctx).scan(root, by) }),
    open: async ({ root }, ctx) => (await get(ctx).open(root), ok),
    cancel: async (_i, ctx) => (await get(ctx).cancel(), ok),
    allow: async ({ path: p }, ctx) => (await get(ctx).allow(p), ok),
    forget: ({ path: p }, ctx) => (get(ctx).forget(p), ok),
    view: ({ path: p, depth, minFrac }, ctx) => get(ctx).view(p, depth, minFrac),
    top: ({ path: p, limit }, ctx) => get(ctx).top(p, limit),
    measure: ({ path: p }, ctx) => get(ctx).measure(p),
    exists: ({ paths: ps }, ctx) => get(ctx).exists(ps),
    remove: ({ path: p, mode }, ctx) => get(ctx).remove(p, mode),
  },
  dispose() {
    engine?.dispose();
    engine = null;
  },
});
