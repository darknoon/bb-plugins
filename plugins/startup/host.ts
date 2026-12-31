import { execFile, spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, type DaemonPlan, type StartupStatus } from "./contract.js";
import {
  DAEMON_LABEL,
  DAEMON_PLIST_PATH,
  DAEMON_RISKS,
  DEFAULT_PIN,
  LABEL,
  MARKER,
  PORT,
  bbPaths,
  daemonInstallCommands,
  launchAgentPlist,
  launchDaemonPlist,
  launcherShell,
  parseVersionPin,
  planLaunch,
  releaseGuardShell,
  runtimeShell,
  shellQuote,
  wrapperScript,
  type InstalledRevision,
  type LaunchPlan,
  type VersionPin,
} from "./launch.js";

const execFileAsync = promisify(execFile);
const HANDOFF_WAIT_SECONDS = 30;
const TAILSCALE_CANDIDATES = ["/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

function uid(): number {
  if (!process.getuid) throw new Error("A POSIX user id is required");
  return process.getuid();
}

async function executable(candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

function runtimeNpxPath(): string {
  return path.join(path.dirname(process.execPath), "npx");
}

async function requireRuntimeNpx(): Promise<string> {
  const candidate = runtimeNpxPath();
  const npx = await executable([candidate]);
  if (npx) return npx;
  throw new Error(
    `npx was not found beside bb's Node executable. Checked ${candidate}. `
    + "Start bb with a Node installation that includes npm/npx, then retry.",
  );
}

function paths() {
  return bbPaths(os.homedir());
}

async function run(file: string, args: string[], timeout = 10_000) {
  return execFileAsync(file, args, { timeout, maxBuffer: 1024 * 1024 });
}

async function launchctlState(target = `gui/${uid()}/${LABEL}`): Promise<{ loaded: boolean; pid: number | null }> {
  try {
    const { stdout } = await run("/bin/launchctl", ["print", target]);
    const pidMatch = stdout.match(/^\s*pid = (\d+)$/m);
    return { loaded: true, pid: pidMatch ? Number(pidMatch[1]) : null };
  } catch {
    return { loaded: false, pid: null };
  }
}

async function runtimeIsManaged(supervisorPids: Array<number | null>): Promise<boolean> {
  const wanted = new Set(supervisorPids.filter((pid): pid is number => pid !== null));
  if (wanted.size === 0) return false;
  let pid = process.pid;
  for (let depth = 0; depth < 24 && pid > 1; depth += 1) {
    if (wanted.has(pid)) return true;
    try {
      const { stdout } = await run("/bin/ps", ["-o", "ppid=", "-p", String(pid)]);
      const parent = Number(stdout.trim());
      if (!Number.isInteger(parent) || parent <= 0 || parent === pid) return false;
      pid = parent;
    } catch {
      return false;
    }
  }
  return false;
}

async function readManaged(plist: string): Promise<{ exists: boolean; managed: boolean }> {
  try {
    const contents = await readFile(plist, "utf8");
    return { exists: true, managed: contents.includes(`<key>${MARKER}</key>`) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, managed: false };
    throw error;
  }
}

async function readPin(): Promise<VersionPin> {
  try {
    const config = JSON.parse(await readFile(paths().config, "utf8")) as { bbVersion?: unknown };
    return typeof config.bbVersion === "string" ? parseVersionPin(config.bbVersion) : DEFAULT_PIN;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_PIN;
    throw error;
  }
}

async function readInstalledRevision(): Promise<InstalledRevision> {
  try {
    const state = JSON.parse(await readFile(paths().appUpdateState, "utf8")) as {
      current?: { packageRoot?: unknown; version?: unknown; nodeAbi?: unknown } | null;
    };
    const current = state.current;
    if (!current || typeof current.packageRoot !== "string" || typeof current.version !== "string") return null;
    return { packageRoot: current.packageRoot, version: current.version, nodeAbi: typeof current.nodeAbi === "string" ? current.nodeAbi : null };
  } catch {
    return null;
  }
}

async function launchPlan(pin: VersionPin): Promise<LaunchPlan> {
  return planLaunch({
    pin,
    paths: paths(),
    installed: await readInstalledRevision(),
    nodeAbi: process.versions.modules,
    nodePath: process.execPath,
    npxPath: runtimeNpxPath(),
    hasLauncher: (root) => existsSync(path.join(root, "dist", "bb-app.js")),
  });
}

async function tailscaleStatus() {
  const binary = await executable(TAILSCALE_CANDIDATES);
  if (!binary) return { available: false, configured: false, detail: "tailscale CLI not found" };
  try {
    const { stdout, stderr } = await run(binary, ["serve", "status"], 15_000);
    const output = `${stdout}\n${stderr}`.trim();
    const blocks = output.split(/\n\s*\n/);
    const relevant = blocks.find((block) => block.includes(`127.0.0.1:${PORT}`) || block.includes(`localhost:${PORT}`) || block.includes(`:${PORT}`));
    return { available: true, configured: Boolean(relevant), detail: relevant ?? (output || null) };
  } catch (error) {
    return { available: true, configured: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function keychainStatus(file: string) {
  try {
    const result = (await readFile(file, "utf8")).trim();
    if (result === "accessible") return { credentialPresent: true, accessible: true, detail: null };
    if (result === "absent") return { credentialPresent: false, accessible: null, detail: "Claude Code credential was not found" };
    if (result.startsWith("inaccessible:")) {
      return { credentialPresent: true, accessible: false, detail: `Startup keychain probe exited ${result.slice("inaccessible:".length)}` };
    }
    return { credentialPresent: false, accessible: null, detail: "Startup keychain probe has not completed" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { credentialPresent: false, accessible: null, detail: "Startup keychain probe has not run" };
    }
    throw error;
  }
}

async function daemonStatus() {
  const p = paths();
  const installed = await readManaged(DAEMON_PLIST_PATH);
  const staged = await readManaged(p.stagedDaemonPlist);
  const state = await launchctlState(`system/${DAEMON_LABEL}`);
  return {
    plistPath: DAEMON_PLIST_PATH,
    stagedPlistPath: staged.managed ? p.stagedDaemonPlist : null,
    installed: installed.exists && installed.managed,
    loaded: state.loaded,
    pid: state.pid,
  };
}

async function status(detail: string | null = null): Promise<StartupStatus> {
  const p = paths();
  const files = await readManaged(p.plist);
  const darwin = process.platform === "darwin";
  const launchctl = darwin ? await launchctlState() : { loaded: false, pid: null };
  const { pid: daemonPid, ...daemon } = darwin
    ? await daemonStatus()
    : { plistPath: DAEMON_PLIST_PATH, stagedPlistPath: null, installed: false, loaded: false, pid: null };
  const plan = await launchPlan(await readPin());
  return {
    supported: darwin,
    platform: process.platform,
    enabled: files.exists && files.managed,
    loaded: launchctl.loaded,
    managed: files.managed,
    runtimeManaged: await runtimeIsManaged([launchctl.pid, daemonPid]),
    launchAgentPath: darwin ? p.plist : null,
    command: plan.command,
    bbVersion: { pin: plan.pin, version: plan.version, packageRoot: plan.packageRoot, fallback: plan.fallback },
    daemon,
    keychain: await keychainStatus(p.keychainStatus),
    tailscale: await tailscaleStatus(),
    detail: darwin ? detail : "Automatic startup currently supports macOS launchd only.",
  };
}

async function atomicWrite(file: string, contents: string, mode: number) {
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, contents, { encoding: "utf8", mode });
  await chmod(temporary, mode);
  await rename(temporary, file);
}

async function commandExitCode(file: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: "ignore" });
    child.once("error", () => resolve(null));
    child.once("exit", (code) => resolve(code));
  });
}

async function probeKeychain(file: string): Promise<void> {
  const username = os.userInfo().username;
  const query = ["find-generic-password", "-s", "Claude Code-credentials", "-a", username];
  const present = await commandExitCode("/usr/bin/security", query);
  if (present !== 0) {
    await atomicWrite(file, "absent\n", 0o600);
    return;
  }
  const accessible = await commandExitCode("/usr/bin/security", ["find-generic-password", "-w", "-s", "Claude Code-credentials", "-a", username]);
  await atomicWrite(file, accessible === 0 ? "accessible\n" : `inaccessible:${accessible ?? "spawn"}\n`, 0o600);
}

// Writes ~/.bb/startup/start-bb.sh, shared by the LaunchAgent and the LaunchDaemon.
async function writeStartScript(pin: VersionPin): Promise<void> {
  const p = paths();
  const npx = await requireRuntimeNpx();
  const tailscale = await executable(TAILSCALE_CANDIDATES);
  await mkdir(p.startupDir, { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(p.stdout), { recursive: true, mode: 0o700 });
  await atomicWrite(p.script, wrapperScript({
    paths: p,
    pin,
    nodePath: process.execPath,
    npxPath: npx,
    tailscale,
    username: os.userInfo().username,
  }), 0o700);
}

async function enable(): Promise<StartupStatus> {
  if (process.platform !== "darwin") return status();
  const p = paths();
  const existing = await readManaged(p.plist);
  if (existing.exists && !existing.managed) throw new Error(`Refusing to overwrite unmanaged LaunchAgent: ${p.plist}`);
  if ((await readManaged(DAEMON_PLIST_PATH)).exists) {
    throw new Error(`A LaunchDaemon is installed at ${DAEMON_PLIST_PATH}. Remove it before enabling the LaunchAgent, or two supervisors will compete for port ${PORT}.`);
  }
  const tailscale = await executable(TAILSCALE_CANDIDATES);
  await mkdir(path.dirname(p.plist), { recursive: true, mode: 0o700 });
  await rm(p.handoffScript, { force: true });
  await probeKeychain(p.keychainStatus);
  await writeStartScript(await readPin());
  await atomicWrite(p.plist, launchAgentPlist(p, path.dirname(process.execPath)), 0o600);
  await run("/usr/bin/plutil", ["-lint", p.plist]);
  await run("/bin/launchctl", ["enable", `gui/${uid()}/${LABEL}`]);
  const launchctl = await launchctlState();
  if (tailscale) {
    try {
      await run(tailscale, ["serve", "--bg", String(PORT)], 20_000);
    } catch {
      // Startup remains valid; status reports the Serve failure.
    }
  }
  return status(launchctl.loaded
    ? "LaunchAgent files updated. The loaded job keeps its current launchd settings until the next login."
    : "LaunchAgent staged. Run the managed handoff or log in again to start it.");
}

async function disable(): Promise<StartupStatus> {
  if (process.platform !== "darwin") return status();
  const p = paths();
  const existing = await readManaged(p.plist);
  if (existing.exists && !existing.managed) throw new Error(`Refusing to remove unmanaged LaunchAgent: ${p.plist}`);
  await run("/bin/launchctl", ["disable", `gui/${uid()}/${LABEL}`]);
  await rm(p.plist, { force: true });
  await rm(p.handoffScript, { force: true });
  const current = await launchctlState();
  const daemon = await daemonStatus();
  // The LaunchDaemon runs the same start script, so keep it while a daemon is staged or installed.
  const daemonNeedsScript = daemon.installed || daemon.stagedPlistPath !== null;
  if (!current.loaded && !daemonNeedsScript) {
    await rm(p.script, { force: true });
    await rm(p.keychainStatus, { force: true });
  }
  return status(current.loaded
    ? "Startup is disabled for future logins. The current bb remains managed until this login session ends."
    : daemonNeedsScript
      ? "The LaunchAgent is disabled. start-bb.sh was kept because the LaunchDaemon uses it."
      : "Startup is disabled and managed files were removed.");
}

async function setPin(value: string): Promise<StartupStatus> {
  const pin = parseVersionPin(value);
  const p = paths();
  await mkdir(p.startupDir, { recursive: true, mode: 0o700 });
  await atomicWrite(p.config, `${JSON.stringify({ bbVersion: pin }, null, 2)}\n`, 0o600);
  const scriptExists = existsSync(p.script);
  if (process.platform === "darwin" && scriptExists) await writeStartScript(pin);
  const plan = await launchPlan(pin);
  const where = plan.fallback ? `npx fallback (${plan.fallback})` : plan.version ? `bb-app ${plan.version}` : "bb-app@latest via npx";
  return status(scriptExists
    ? `bb version pin set to ${pin}; the next managed start runs ${where}. The running bb is unchanged.`
    : `bb version pin set to ${pin}. It takes effect when startup is enabled.`);
}

async function stageDaemon(): Promise<DaemonPlan> {
  if (process.platform !== "darwin") throw new Error("The LaunchDaemon option is supported only on macOS.");
  const p = paths();
  const username = os.userInfo().username;
  const { stdout: group } = await run("/usr/bin/id", ["-gn", username]);
  await writeStartScript(await readPin());
  await probeKeychain(p.keychainStatus);
  // Create the log files as this user so launchd does not create them root-owned.
  for (const log of [p.daemonStdout, p.daemonStderr]) await writeFile(log, "", { flag: "a", mode: 0o600 });
  await atomicWrite(p.stagedDaemonPlist, launchDaemonPlist(p, {
    nodeDirectory: path.dirname(process.execPath),
    username,
    group: group.trim() || "staff",
  }), 0o644);
  await run("/usr/bin/plutil", ["-lint", p.stagedDaemonPlist]);
  const commands = daemonInstallCommands(p, uid());
  return {
    status: await status("LaunchDaemon plist staged. Nothing was installed; a human must run the sudo commands."),
    stagedPlistPath: p.stagedDaemonPlist,
    plistPath: DAEMON_PLIST_PATH,
    commands: commands.install,
    revertCommands: commands.revert,
    risks: DAEMON_RISKS,
  };
}

async function scheduleHandoff(delaySeconds: number) {
  if (process.platform !== "darwin") throw new Error("Managed handoff is supported only on macOS.");
  const p = paths();
  const current = await status();
  if (!current.enabled) throw new Error("Startup is not enabled; run `bb startup enable --no-handoff` first.");
  if (current.daemon.installed) throw new Error(`A LaunchDaemon is installed at ${DAEMON_PLIST_PATH}; restart it with launchd instead of the LaunchAgent handoff.`);
  if (current.keychain.credentialPresent && current.keychain.accessible !== true) {
    throw new Error(`Refusing handoff because the LaunchAgent cannot read the existing Claude credential (${current.keychain.detail ?? "unknown error"}).`);
  }
  const npx = await requireRuntimeNpx();
  const bootstrap = current.loaded
    ? ""
    : `/bin/launchctl bootstrap gui/${uid()} ${shellQuote(p.plist)}\n`;
  const script = `#!/bin/zsh
set -u
umask 077
trap '/bin/rm -f "$0"' EXIT
exec >> ${shellQuote(p.handoffLog)} 2>&1
${runtimeShell(process.execPath, npx)}
${launcherShell(p, await readPin())}
/bin/sleep ${delaySeconds}
resolve_bb_app || exit $?
if ! "\${bb_app[@]}" stop; then
  echo "bb-app stop failed; refusing to start a second instance" >&2
  exit 1
fi
${releaseGuardShell(p.runtimeFile)}
deadline=$((SECONDS + ${HANDOFF_WAIT_SECONDS}))
while bb_is_running && (( SECONDS < deadline )); do
  /bin/sleep 1
done
if bb_is_running; then
  echo "bb did not release port ${PORT} and its runtime record within ${HANDOFF_WAIT_SECONDS} seconds; refusing handoff" >&2
  exit 1
fi
${bootstrap}`;
  await atomicWrite(p.handoffScript, script, 0o700);
  const child = spawn(p.handoffScript, [], { detached: true, stdio: "ignore" });
  child.unref();
  return { scheduled: true, delaySeconds };
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    status: () => status(),
    enable: () => enable(),
    disable: () => disable(),
    setPin: ({ pin }) => setPin(pin),
    stageDaemon: () => stageDaemon(),
    handoff: ({ delaySeconds }) => scheduleHandoff(delaySeconds),
  },
});
