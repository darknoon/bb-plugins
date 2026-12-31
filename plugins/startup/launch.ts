// Pure helpers for the start script, the LaunchAgent and the LaunchDaemon. No I/O here, so the
// generated shell and plists can be tested without touching launchd.

export const LABEL = "app.getbb.startup";
export const DAEMON_LABEL = "app.getbb.startup.daemon";
export const DAEMON_PLIST_PATH = `/Library/LaunchDaemons/${DAEMON_LABEL}.plist`;
export const PORT = 38886;
export const MARKER = "BBStartupPluginManaged";
export const SYSTEM_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

// "installed": the bb-app that bb's in-app updater last installed (~/.bb/bb-app-update.json).
// "latest": `npx --yes bb-app@latest` (the old behaviour; needs npm and free disk at every start).
// "<semver>": ~/.bb/app-versions/<semver>, started with --bundled so that exact version runs.
export type VersionPin = string;
export const DEFAULT_PIN: VersionPin = "installed";
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function parseVersionPin(value: string): VersionPin {
  const pin = value.trim();
  if (pin === "installed" || pin === "latest" || SEMVER.test(pin)) return pin;
  throw new Error(`Invalid bb version pin "${value}". Use "installed", "latest" or a version such as 0.52.1.`);
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export type BbPaths = {
  home: string;
  dataDir: string;
  appUpdateState: string;
  appVersionsDir: string;
  runtimeFile: string;
  startupDir: string;
  config: string;
  script: string;
  handoffScript: string;
  handoffLog: string;
  keychainStatus: string;
  plist: string;
  stagedDaemonPlist: string;
  stdout: string;
  stderr: string;
  daemonStdout: string;
  daemonStderr: string;
};

export function bbPaths(home: string): BbPaths {
  const dataDir = `${home}/.bb`;
  const startupDir = `${dataDir}/startup`;
  return {
    home,
    dataDir,
    appUpdateState: `${dataDir}/bb-app-update.json`,
    appVersionsDir: `${dataDir}/app-versions`,
    runtimeFile: `${dataDir}/bb-app-runtime.json`,
    startupDir,
    config: `${startupDir}/config.json`,
    script: `${startupDir}/start-bb.sh`,
    handoffScript: `${startupDir}/handoff.sh`,
    handoffLog: `${dataDir}/logs/startup.handoff.log`,
    keychainStatus: `${startupDir}/keychain-status`,
    plist: `${home}/Library/LaunchAgents/${LABEL}.plist`,
    stagedDaemonPlist: `${startupDir}/${DAEMON_LABEL}.plist`,
    stdout: `${dataDir}/logs/startup.stdout.log`,
    stderr: `${dataDir}/logs/startup.stderr.log`,
    daemonStdout: `${dataDir}/logs/startup.daemon.stdout.log`,
    daemonStderr: `${dataDir}/logs/startup.daemon.stderr.log`,
  };
}

export type InstalledRevision = { packageRoot: string; version: string; nodeAbi: string | null } | null;

export type LaunchPlan = {
  pin: VersionPin;
  // Version that will run, or null when npx resolves it at start time.
  version: string | null;
  packageRoot: string | null;
  // Why the pinned install is not used; null when it is.
  fallback: string | null;
  command: string;
};

export function pinnedPackageRoot(p: BbPaths, pin: VersionPin): string | null {
  if (pin === "latest" || pin === "installed") return null;
  return `${p.appVersionsDir}/${pin}/node_modules/bb-app`;
}

// Mirrors resolve_bb_app() in launcherShell() so status reports what the next start will run.
export function planLaunch(args: {
  pin: VersionPin;
  paths: BbPaths;
  installed: InstalledRevision;
  nodeAbi: string;
  nodePath: string;
  npxPath: string;
  hasLauncher: (packageRoot: string) => boolean;
}): LaunchPlan {
  const { pin, installed } = args;
  const npxSpec = pin === "latest" || pin === "installed" ? "bb-app@latest" : `bb-app@${pin}`;
  const startArgs = pin === "latest" || pin === "installed" ? "start" : "start --bundled";
  const npx = (fallback: string | null): LaunchPlan => ({
    pin,
    version: pin === "latest" || pin === "installed" ? null : pin,
    packageRoot: null,
    fallback,
    command: `${args.npxPath} --yes ${npxSpec} ${startArgs}`,
  });
  if (pin === "latest") return npx(null);
  let root: string | null;
  let version: string;
  if (pin === "installed") {
    if (!installed) return npx(`no in-app install is recorded in ${args.paths.appUpdateState}`);
    root = installed.packageRoot;
    version = installed.version;
  } else {
    root = pinnedPackageRoot(args.paths, pin);
    version = pin;
  }
  if (!root || !args.hasLauncher(root)) return npx(`pinned bb-app not found at ${root}`);
  if (installed && installed.packageRoot === root && installed.nodeAbi && installed.nodeAbi !== args.nodeAbi) {
    return npx(`bb-app ${version} was installed for Node ABI ${installed.nodeAbi}; this Node is ABI ${args.nodeAbi}`);
  }
  return { pin, version, packageRoot: root, fallback: null, command: `${args.nodePath} ${root}/dist/bb-app.js ${startArgs}` };
}

// Defines resolve_bb_app, which sets bb_app (launcher argv), bb_app_start_args and bb_app_note.
// Expects $node_path and $npx_path to be set by the caller.
export function launcherShell(p: BbPaths, pin: VersionPin): string {
  return `bb_pin=${shellQuote(pin)}
bb_app=()
bb_app_start_args=()
bb_app_note=""
resolve_bb_app() {
  local state=${shellQuote(p.appUpdateState)} root="" version="" npx_spec="bb-app@latest"
  local current_root="" want_abi="" have_abi=""
  case "$bb_pin" in
    latest)
      ;;
    installed)
      if [[ -f "$state" ]]; then
        root=$(/usr/bin/plutil -extract current.packageRoot raw -o - "$state" 2>/dev/null || true)
      fi
      [[ -z "$root" ]] && bb_app_note="no in-app install is recorded in $state"
      ;;
    *)
      root=${shellQuote(p.appVersionsDir)}/"$bb_pin"/node_modules/bb-app
      npx_spec="bb-app@$bb_pin"
      bb_app_start_args=(--bundled)
      ;;
  esac
  if [[ -n "$root" && ! -f "$root/dist/bb-app.js" ]]; then
    bb_app_note="pinned bb-app not found at $root"
    root=""
  fi
  if [[ -n "$root" && -f "$state" ]]; then
    current_root=$(/usr/bin/plutil -extract current.packageRoot raw -o - "$state" 2>/dev/null || true)
    if [[ "$current_root" == "$root" ]]; then
      want_abi=$(/usr/bin/plutil -extract current.nodeAbi raw -o - "$state" 2>/dev/null || true)
      have_abi=$("$node_path" -p process.versions.modules 2>/dev/null || true)
      if [[ -n "$want_abi" && "$want_abi" != "$have_abi" ]]; then
        bb_app_note="bb-app at $root was installed for Node ABI $want_abi; this Node is ABI $have_abi"
        root=""
      fi
    fi
  fi
  if [[ -n "$root" ]]; then
    bb_app=("$node_path" "$root/dist/bb-app.js")
  elif [[ -n "$npx_path" && -x "$npx_path" ]]; then
    bb_app=("$npx_path" --yes "$npx_spec")
  else
    echo "no usable bb-app: \${bb_app_note:-pin is latest} and npx is unavailable" >&2
    return 127
  fi
}
`;
}

export function releaseGuardShell(runtimeFile: string): string {
  return `bb_is_running() {
  if /usr/sbin/lsof -nP -iTCP:${PORT} -sTCP:LISTEN >/dev/null 2>&1; then
    return 0
  fi
  if [[ -f ${shellQuote(runtimeFile)} ]]; then
    runtime_pid=$(/usr/bin/plutil -extract pid raw -o - ${shellQuote(runtimeFile)} 2>/dev/null || true)
    if [[ "$runtime_pid" =~ '^[0-9]+$' ]] && /bin/kill -0 "$runtime_pid" >/dev/null 2>&1; then
      return 0
    fi
  fi
  return 1
}
`;
}

// Resolves node and npx. The pinned path needs only node; npx is the fallback.
export function runtimeShell(nodePath: string, npxPath: string): string {
  return `node_path=${shellQuote(nodePath)}
if [[ ! -x "$node_path" ]]; then
  node_path=$(/bin/zsh -lic 'command -v node' 2>/dev/null | /usr/bin/tail -n 1)
fi
if [[ -z "$node_path" || ! -x "$node_path" ]]; then
  echo "the configured node is unavailable and the login shell could not find a replacement" >&2
  exit 127
fi
npx_path=${shellQuote(npxPath)}
if [[ ! -x "$npx_path" ]]; then
  npx_path="\${node_path:h}/npx"
fi
if [[ ! -x "$npx_path" ]]; then
  npx_path=$(/bin/zsh -lic 'command -v npx' 2>/dev/null | /usr/bin/tail -n 1)
fi
export PATH="\${node_path:h}:${SYSTEM_PATH}"
`;
}

export function wrapperScript(args: {
  paths: BbPaths;
  pin: VersionPin;
  nodePath: string;
  npxPath: string;
  tailscale: string | null;
  username: string;
}): string {
  const p = args.paths;
  const tailscaleCommand = args.tailscale
    ? `${shellQuote(args.tailscale)} serve --bg ${PORT} || true`
    : `echo "tailscale CLI not found; skipping Serve reconciliation" >&2`;
  return `#!/bin/zsh
set -u
umask 077

# Managed by the bb Startup plugin. Never writes credential contents.
# Used by both the per-user LaunchAgent and the optional LaunchDaemon.
${runtimeShell(args.nodePath, args.npxPath)}
${launcherShell(p, args.pin)}
${releaseGuardShell(p.runtimeFile)}
waited_seconds=0
while bb_is_running; do
  if (( waited_seconds % 30 == 0 )); then
    echo "waiting for port ${PORT} and the previous bb runtime to be released"
  fi
  /bin/sleep 1
  (( waited_seconds += 1 ))
done

# Keychain probe: without a desktop login (LaunchDaemon) the login keychain is locked,
# so this records "inaccessible:<exit>" and \`bb startup status\` reports it.
if /usr/bin/security find-generic-password -s 'Claude Code-credentials' -a ${shellQuote(args.username)} >/dev/null 2>&1; then
  if /usr/bin/security find-generic-password -w -s 'Claude Code-credentials' -a ${shellQuote(args.username)} >/dev/null 2>&1; then
    echo accessible > ${shellQuote(p.keychainStatus)}
  else
    probe_exit=$?
    echo "inaccessible:$probe_exit" > ${shellQuote(p.keychainStatus)}
    echo "warning: the Claude Code keychain credential is not readable (exit $probe_exit); providers that use the login keychain will fail until it is unlocked" >&2
  fi
else
  echo absent > ${shellQuote(p.keychainStatus)}
fi
/bin/chmod 600 ${shellQuote(p.keychainStatus)}

resolve_bb_app || exit $?
[[ -n "$bb_app_note" ]] && echo "falling back to npx: $bb_app_note" >&2
echo "starting bb (pin $bb_pin): \${bb_app[*]} start \${bb_app_start_args[*]}"

# Let the previous launcher remove its runtime record before claiming it.
/bin/sleep 3
${tailscaleCommand}
exec "\${bb_app[@]}" start "\${bb_app_start_args[@]}"
`;
}

function environmentXml(entries: Record<string, string>): string {
  return Object.entries(entries)
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join("\n");
}

export function launchAgentPlist(p: BbPaths, nodeDirectory: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>${MARKER}</key>
  <true/>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(p.script)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(p.home)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environmentXml({ HOME: p.home, PATH: `${nodeDirectory}:${SYSTEM_PATH}` })}
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(p.stdout)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(p.stderr)}</string>
</dict>
</plist>
`;
}

// System-domain job that runs the same start script as the user, without a desktop login.
// It is staged in ~/.bb/startup; a human installs it into /Library/LaunchDaemons with sudo.
export function launchDaemonPlist(p: BbPaths, args: { nodeDirectory: string; username: string; group: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${DAEMON_LABEL}</string>
  <key>${MARKER}</key>
  <true/>
  <key>UserName</key>
  <string>${xmlEscape(args.username)}</string>
  <key>GroupName</key>
  <string>${xmlEscape(args.group)}</string>
  <key>InitGroups</key>
  <true/>
  <key>SessionCreate</key>
  <true/>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(p.script)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(p.home)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environmentXml({ HOME: p.home, USER: args.username, LOGNAME: args.username, PATH: `${args.nodeDirectory}:${SYSTEM_PATH}` })}
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(p.daemonStdout)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(p.daemonStderr)}</string>
</dict>
</plist>
`;
}

export function daemonInstallCommands(p: BbPaths, uid: number): { install: string[]; revert: string[] } {
  const agent = `gui/${uid}/${LABEL}`;
  return {
    install: [
      "# 1. Install the staged LaunchDaemon (root-owned, mode 644) and check it:",
      `sudo /usr/bin/install -m 644 -o root -g wheel ${shellQuote(p.stagedDaemonPlist)} ${DAEMON_PLIST_PATH}`,
      `sudo /usr/bin/plutil -lint ${DAEMON_PLIST_PATH}`,
      "# 2. Keep the LaunchAgent from starting a second bb at the next login (keeps its plist for rollback):",
      `/bin/launchctl disable ${agent}`,
      "# 3. Load the daemon. Its start script waits until the current bb releases port 38886:",
      `sudo /bin/launchctl bootstrap system ${DAEMON_PLIST_PATH}`,
      "# 4. Stop the current bb so the daemon takes over (interrupts running turns). If bb was started by hand, use `bb-app stop` instead:",
      `/bin/launchctl bootout ${agent}`,
      "# 5. Verify:",
      `sudo /bin/launchctl print system/${DAEMON_LABEL} | grep -E 'state =|pid ='`,
      `curl -fsS -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:${PORT}/`,
    ],
    revert: [
      `sudo /bin/launchctl bootout system/${DAEMON_LABEL}`,
      `sudo /bin/rm ${DAEMON_PLIST_PATH}`,
      `/bin/launchctl enable ${agent}`,
      `/bin/launchctl bootstrap gui/${uid} ${shellQuote(p.plist)}`,
    ],
  };
}

export const DAEMON_RISKS = [
  "Keychain: with nobody logged in, the login keychain stays locked. Providers that read credentials from it (Claude Code's \"Claude Code-credentials\" item) fail until someone logs in. The start script's keychain probe records the result; check `bb startup status` → Claude keychain after a no-login boot.",
  "Desktop session: the daemon runs outside the Aqua (GUI) session. The bb desktop browser, desktop browser automation, `open`, Screen Sharing-dependent tools and macOS permission (TCC) prompts do not work for bb or its threads, even after someone logs in later.",
  "FileVault: a cold boot, power loss or crash restart still stops at the FileVault unlock screen until someone enters the disk password. Only a planned `sudo fdesetup authrestart` skips that once. The daemon helps after the disk is unlocked, when nobody logs in to the desktop.",
  "Two supervisors: leave the LaunchAgent disabled while the daemon is installed. If both are loaded, the second waits for port 38886 forever.",
];
