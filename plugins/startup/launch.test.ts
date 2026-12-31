// Run with: npm test (node --test; Node 22.18+ strips the types).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DAEMON_LABEL,
  DAEMON_PLIST_PATH,
  bbPaths,
  daemonInstallCommands,
  launchDaemonPlist,
  launcherShell,
  parseVersionPin,
  planLaunch,
  wrapperScript,
} from "./launch.ts";

const p = bbPaths("/Users/test");
const installed = { packageRoot: "/Users/test/.bb/app-versions/0.52.1/node_modules/bb-app", version: "0.52.1", nodeAbi: "127" };
const base = { paths: p, installed, nodeAbi: "127", nodePath: "/opt/node/bin/node", npxPath: "/opt/node/bin/npx", hasLauncher: () => true };

test("parseVersionPin accepts installed, latest and versions only", () => {
  assert.equal(parseVersionPin("installed"), "installed");
  assert.equal(parseVersionPin(" latest "), "latest");
  assert.equal(parseVersionPin("0.52.1"), "0.52.1");
  assert.equal(parseVersionPin("0.53.0-beta.1"), "0.53.0-beta.1");
  assert.throws(() => parseVersionPin("../../etc"));
  assert.throws(() => parseVersionPin("0.52"));
  assert.throws(() => parseVersionPin("0.52.1; rm -rf ~"));
});

test("installed pin runs the in-app install with node, not npx", () => {
  const plan = planLaunch({ ...base, pin: "installed" });
  assert.equal(plan.fallback, null);
  assert.equal(plan.version, "0.52.1");
  assert.equal(plan.command, `/opt/node/bin/node ${installed.packageRoot}/dist/bb-app.js start`);
});

test("explicit pin uses app-versions with --bundled", () => {
  const plan = planLaunch({ ...base, pin: "0.51.0", installed: null });
  assert.equal(plan.packageRoot, "/Users/test/.bb/app-versions/0.51.0/node_modules/bb-app");
  assert.match(plan.command, /bb-app\.js start --bundled$/);
});

test("missing install, ABI mismatch and latest fall back to npx", () => {
  assert.equal(planLaunch({ ...base, pin: "installed", hasLauncher: () => false }).command, "/opt/node/bin/npx --yes bb-app@latest start");
  assert.equal(planLaunch({ ...base, pin: "0.51.0", hasLauncher: () => false }).command, "/opt/node/bin/npx --yes bb-app@0.51.0 start --bundled");
  assert.match(planLaunch({ ...base, pin: "installed", nodeAbi: "137" }).fallback ?? "", /Node ABI 127/);
  assert.match(planLaunch({ ...base, pin: "installed", installed: null }).fallback ?? "", /no in-app install/);
  const latest = planLaunch({ ...base, pin: "latest" });
  assert.equal(latest.fallback, null);
  assert.equal(latest.command, "/opt/node/bin/npx --yes bb-app@latest start");
});

test("daemon plist runs the shared start script as the user", () => {
  const plist = launchDaemonPlist(p, { nodeDirectory: "/opt/node/bin", username: "test", group: "staff" });
  assert.match(plist, new RegExp(`<string>${DAEMON_LABEL}</string>`));
  assert.match(plist, /<key>UserName<\/key>\s*<string>test<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<string>\/Users\/test\/\.bb\/startup\/start-bb\.sh<\/string>/);
  if (process.platform === "darwin") {
    const dir = mkdtempSync(path.join(os.tmpdir(), "startup-test-"));
    const file = path.join(dir, "daemon.plist");
    writeFileSync(file, plist);
    execFileSync("/usr/bin/plutil", ["-lint", file]);
  }
});

test("install commands use sudo only as printed text and target the system domain", () => {
  const { install, revert } = daemonInstallCommands(p, 501);
  assert.ok(install.some((line) => line.startsWith("sudo /usr/bin/install -m 644 -o root -g wheel") && line.endsWith(DAEMON_PLIST_PATH)));
  assert.ok(install.includes(`sudo /bin/launchctl bootstrap system ${DAEMON_PLIST_PATH}`));
  assert.ok(install.includes("/bin/launchctl disable gui/501/app.getbb.startup"));
  assert.ok(revert.includes(`sudo /bin/launchctl bootout system/${DAEMON_LABEL}`));
});

test("generated start script is valid zsh", { skip: process.platform !== "darwin" && "zsh check runs on macOS" }, () => {
  const script = wrapperScript({ paths: p, pin: "installed", nodePath: "/opt/node/bin/node", npxPath: "/opt/node/bin/npx", tailscale: null, username: "test" });
  const dir = mkdtempSync(path.join(os.tmpdir(), "startup-test-"));
  const file = path.join(dir, "start-bb.sh");
  writeFileSync(file, script);
  execFileSync("/bin/zsh", ["-n", file]);
});

// Runs resolve_bb_app against a fake ~/.bb so the shell and planLaunch agree.
function resolveInShell(home: string, pin: string, nodePath: string): string {
  const probe = `set -u
node_path=${JSON.stringify(nodePath)}
npx_path=${JSON.stringify(path.join(home, "npx"))}
${launcherShell(bbPaths(home), pin)}
resolve_bb_app || exit $?
print -r -- "\${bb_app[*]} start \${bb_app_start_args[*]}|$bb_app_note"
`;
  return execFileSync("/bin/zsh", ["-c", probe], { encoding: "utf8" }).trim();
}

test("resolve_bb_app picks the pinned install and falls back when it is missing", { skip: process.platform !== "darwin" && "uses macOS plutil" }, () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "startup-home-"));
  const root = path.join(home, ".bb", "app-versions", "0.52.1", "node_modules", "bb-app");
  mkdirSync(path.join(root, "dist"), { recursive: true });
  writeFileSync(path.join(root, "dist", "bb-app.js"), "");
  const abi = process.versions.modules;
  writeFileSync(path.join(home, ".bb", "bb-app-update.json"), JSON.stringify({ current: { kind: "npm", packageRoot: root, version: "0.52.1", nodeAbi: abi } }));
  const node = process.execPath;
  const npx = path.join(home, "npx");
  writeFileSync(npx, "#!/bin/sh\n");
  chmodSync(npx, 0o755);

  assert.equal(resolveInShell(home, "installed", node), `${node} ${root}/dist/bb-app.js start |`);
  assert.equal(resolveInShell(home, "0.52.1", node), `${node} ${root}/dist/bb-app.js start --bundled|`);
  assert.match(resolveInShell(home, "0.40.0", node), new RegExp(`^${npx} --yes bb-app@0\\.40\\.0 start --bundled\\|pinned bb-app not found`));
  assert.equal(resolveInShell(home, "latest", node), `${npx} --yes bb-app@latest start |`);

  writeFileSync(path.join(home, ".bb", "bb-app-update.json"), JSON.stringify({ current: { kind: "npm", packageRoot: root, version: "0.52.1", nodeAbi: "1" } }));
  assert.match(resolveInShell(home, "installed", node), new RegExp(`^${npx} --yes bb-app@latest start \\|.*Node ABI 1;`));
});
