import type { BbPluginApi, PluginCliContext, PluginCliResult } from "@get-bb/plugin-sdk";
import { hostContract, rpcContract, type ActiveThread, type DaemonPlan, type StartupStatus } from "./contract.js";

const THREAD_PAGE_SIZE = 200;
// Short pause before the detached handoff script stops bb. It only needs to outlive the
// RPC/CLI response that reports the schedule; the UI then watches the realtime connection
// drop and return to know when the restart finished.
const HANDOFF_DELAY_SECONDS = 2;

function usage(exitCode = 0): PluginCliResult {
  return {
    exitCode,
    stdout: [
      "Usage:",
      "  bb startup status [--host <host-id>]",
      "  bb startup enable [--host <host-id>] [--no-handoff]",
      "  bb startup disable [--host <host-id>]",
      "  bb startup handoff [--host <host-id>]",
      "  bb startup pin [installed|latest|<version>] [--host <host-id>]",
      "  bb startup daemon [--host <host-id>]",
      "",
      "The primary host is used when --host is omitted.",
      "Startup runs the installed bb-app (pin \"installed\") and falls back to npx only if that",
      "install is missing. `pin` with no value shows the pin; `pin latest` restores bb-app@latest.",
      "`daemon` stages a LaunchDaemon that starts bb without a desktop login and prints the sudo",
      "commands for a human to run. It never runs sudo itself.",
    ].join("\n") + "\n",
  };
}

const COMMANDS = ["status", "enable", "disable", "handoff", "pin", "daemon"];

function parseArgs(argv: string[]): { command: string; hostId?: string; noHandoff: boolean; value?: string } {
  const args = [...argv];
  const command = args.shift() ?? "status";
  let hostId: string | undefined;
  let noHandoff = false;
  let value: string | undefined;
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--host") {
      hostId = args.shift();
      if (!hostId) throw new Error("--host requires a host id");
    } else if (arg === "--no-handoff") {
      noHandoff = true;
    } else if (command === "pin" && value === undefined && arg !== undefined && !arg.startsWith("-")) {
      value = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { command, hostId, noHandoff, value };
}

function formatVersion(status: StartupStatus): string {
  const { pin, version, fallback } = status.bbVersion;
  if (fallback) return `pin ${pin}; npx fallback because ${fallback}`;
  if (pin === "latest") return "pin latest (bb-app@latest via npx at every start)";
  return `pin ${pin} → ${version ?? "unknown"}`;
}

function formatDaemon(status: StartupStatus): string {
  const { daemon } = status;
  if (daemon.installed) return `installed at ${daemon.plistPath}${daemon.loaded ? " (loaded)" : " (not loaded)"}`;
  if (daemon.stagedPlistPath) return `staged at ${daemon.stagedPlistPath}; not installed`;
  return "not installed";
}

function formatDaemonPlan(hostId: string, plan: DaemonPlan): string {
  return [
    formatStatus(hostId, plan.status).trimEnd(),
    "",
    `Staged LaunchDaemon: ${plan.stagedPlistPath}`,
    `It runs the same start script as the LaunchAgent, as this user, after boot once FileVault is unlocked.`,
    "",
    "Risks:",
    ...plan.risks.map((risk) => `- ${risk}`),
    "",
    "To install, a human runs these in a terminal on the host:",
    ...plan.commands,
    "",
    "To revert:",
    ...plan.revertCommands,
  ].join("\n") + "\n";
}

function formatStatus(hostId: string, status: StartupStatus): string {
  const lines = [
    `Host: ${hostId}`,
    `Platform: ${status.platform}`,
    `Startup: ${status.enabled ? "enabled" : "disabled"}${status.loaded ? " (loaded)" : ""}`,
    `Current runtime: ${status.runtimeManaged ? "launchd-managed" : "not launchd-managed"}`,
    `Managed files: ${status.managed ? "yes" : "no"}`,
    `bb version: ${formatVersion(status)}`,
    `Command: ${status.command ?? "unavailable"}`,
    `LaunchAgent: ${status.launchAgentPath ?? "unavailable"}`,
    `LaunchDaemon: ${formatDaemon(status)}`,
    `Claude keychain: ${status.keychain.credentialPresent ? (status.keychain.accessible ? "accessible from startup" : "present but inaccessible") : "credential not detected"}`,
    `Tailscale Serve: ${status.tailscale.configured ? "configured for port 38886" : "not confirmed"}`,
  ];
  if (status.keychain.detail) lines.push(`Keychain detail: ${status.keychain.detail}`);
  if (status.tailscale.detail) lines.push(`Tailscale detail: ${status.tailscale.detail}`);
  if (status.detail) lines.push(`Detail: ${status.detail}`);
  return lines.join("\n") + "\n";
}

export default async function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function primaryHost(signal?: AbortSignal): Promise<string> {
    const config = await bb.sdk.system.config({ signal });
    if (!config.primaryHostId) throw new Error("No primary bb host is configured.");
    return config.primaryHostId;
  }

  async function selectedHost(explicit: string | undefined, ctx: PluginCliContext): Promise<string> {
    if (explicit) return explicit;
    return primaryHost(ctx.signal);
  }

  async function activeThreads(signal?: AbortSignal): Promise<ActiveThread[]> {
    const active: ActiveThread[] = [];
    for (let offset = 0; ; offset += THREAD_PAGE_SIZE) {
      const page = await bb.sdk.threads.list({
        includeHidden: true,
        limit: THREAD_PAGE_SIZE,
        offset,
        signal,
      });
      for (const thread of page) {
        if (thread.status === "active" || thread.status === "starting" || thread.status === "stopping") {
          active.push({
            id: thread.id,
            title: thread.title ?? thread.titleFallback ?? "Untitled thread",
            providerId: thread.providerId,
            status: thread.status,
          });
        }
      }
      if (page.length < THREAD_PAGE_SIZE) break;
    }
    return active;
  }

  bb.rpc.register(rpcContract, {
    async status() {
      const hostId = await primaryHost();
      return { hostId, status: await host.call("status", null, { hostId }) };
    },
    async enable() {
      const hostId = await primaryHost();
      return { hostId, status: await host.call("enable", null, { hostId }) };
    },
    async disable() {
      const hostId = await primaryHost();
      return { hostId, status: await host.call("disable", null, { hostId }) };
    },
    async setPin({ pin }) {
      const hostId = await primaryHost();
      return { hostId, status: await host.call("setPin", { pin }, { hostId }) };
    },
    async handoff({ allowActive }) {
      const hostId = await primaryHost();
      const running = await activeThreads();
      if (running.length > 0 && !allowActive) {
        return { hostId, scheduled: false, delaySeconds: HANDOFF_DELAY_SECONDS, activeThreads: running };
      }
      const result = await host.call("handoff", { delaySeconds: HANDOFF_DELAY_SECONDS }, { hostId });
      return { hostId, ...result, activeThreads: running };
    },
  });

  bb.cli.register({
    name: "startup",
    summary: "Manage automatic bb startup on a macOS host",
    commands: [
      { name: "status", summary: "Show startup state", usage: "bb startup status [--host <host-id>]" },
      { name: "enable", summary: "Install startup and hand off the running bb", usage: "bb startup enable [--host <host-id>] [--no-handoff]" },
      { name: "disable", summary: "Remove automatic startup", usage: "bb startup disable [--host <host-id>]" },
      { name: "handoff", summary: "Restart bb under launchd management", usage: "bb startup handoff [--host <host-id>]" },
      { name: "pin", summary: "Show or set the bb version startup runs", usage: "bb startup pin [installed|latest|<version>] [--host <host-id>]" },
      { name: "daemon", summary: "Stage a LaunchDaemon and print sudo install commands", usage: "bb startup daemon [--host <host-id>]" },
    ],
    async run(argv, ctx) {
      try {
        if (argv.includes("--help") || argv.includes("-h")) return usage();
        const parsed = parseArgs(argv);
        if (!COMMANDS.includes(parsed.command)) return usage(2);
        if (parsed.noHandoff && parsed.command !== "enable") throw new Error("--no-handoff is only valid with enable");
        const hostId = await selectedHost(parsed.hostId, ctx);
        if (parsed.command === "pin") {
          const status = parsed.value
            ? await host.call("setPin", { pin: parsed.value }, { hostId, signal: ctx.signal })
            : await host.call("status", null, { hostId, signal: ctx.signal });
          return { exitCode: 0, stdout: `${formatVersion(status)}\nCommand: ${status.command ?? "unavailable"}\n${status.detail ? `Detail: ${status.detail}\n` : ""}` };
        }
        if (parsed.command === "daemon") {
          const plan = await host.call("stageDaemon", null, { hostId, signal: ctx.signal });
          return { exitCode: 0, stdout: formatDaemonPlan(hostId, plan) };
        }
        if (parsed.command === "handoff") {
          const result = await host.call("handoff", { delaySeconds: HANDOFF_DELAY_SECONDS }, { hostId, signal: ctx.signal });
          return { exitCode: 0, stdout: `Managed handoff scheduled on ${hostId} in ${result.delaySeconds} seconds.\n` };
        }
        if (parsed.command === "enable") {
          const status = await host.call("enable", null, { hostId, signal: ctx.signal });
          if (!status.supported) return { exitCode: 1, stderr: formatStatus(hostId, status) };
          let message = formatStatus(hostId, status);
          if (!parsed.noHandoff) {
            const handoff = await host.call("handoff", { delaySeconds: HANDOFF_DELAY_SECONDS }, { hostId, signal: ctx.signal });
            message += `Managed handoff scheduled in ${handoff.delaySeconds} seconds.\n`;
          }
          return { exitCode: 0, stdout: message };
        }
        const status = parsed.command === "disable"
          ? await host.call("disable", null, { hostId, signal: ctx.signal })
          : await host.call("status", null, { hostId, signal: ctx.signal });
        return { exitCode: status.supported ? 0 : 1, [status.supported ? "stdout" : "stderr"]: formatStatus(hostId, status) };
      } catch (error) {
        return { exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
      }
    },
  });

  bb.log.info("registered `bb startup` host-management commands");
}
