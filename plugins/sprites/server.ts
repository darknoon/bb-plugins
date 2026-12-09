import type { BbPluginApi, MachineExecutor } from "@get-bb/plugin-sdk";
import type { PluginMachineProviderProgress } from "@get-bb/plugin-sdk/machine-provider";
import { createHash } from "node:crypto";
import { z } from "zod";
import { isSpriteName, SpritesClient } from "./sprites-client.js";
import { ensureTailnet, leaveTailnet, type TailnetSettings } from "./tailnet.js";

const PROVIDER_ID = "sprite";
const ICON = "./sprite-icon.svg";
/** Each hold is one exec of `sleep`; Sprites pause ~15–30 s after the last exec ends. */
const HOLD_SECONDS = 50;

const SETTINGS = {
  spritesToken: {
    type: "string",
    secret: true,
    label: "Sprites API token",
    description: "A Sprites token for the org the Sprites are created in (sprites.dev → Tokens).",
  },
  tailscaleOAuthClientId: {
    type: "string",
    label: "Tailscale OAuth client id",
    description:
      "Optional. With a client set, every Sprite joins your tailnet so it can reach a bb server that is only on the tailnet.",
  },
  tailscaleOAuthClientSecret: {
    type: "string",
    secret: true,
    label: "Tailscale OAuth client secret",
    description: "The tskey-client-… secret of the same OAuth client (scope auth_keys, owning the tags below).",
  },
  tailscaleTags: {
    type: "string",
    label: "Tailscale tags",
    description: "Comma-separated tags for Sprite devices on the tailnet.",
    default: "tag:sprite",
  },
  idleMinutes: {
    type: "number",
    label: "Sleep after idle (minutes)",
    description:
      "Let a Sprite sleep after this long with no thread or terminal activity. 0 keeps it awake while bb is running.",
    default: 10,
  },
} as const;

interface Resolved {
  token: string;
  tailnet: TailnetSettings | null;
  idleMs: number | null;
}

const inputsSchema = z
  .object({
    /** Attach an existing Sprite instead of creating one. bb never deletes it. */
    spriteName: z
      .string()
      .trim()
      .refine(isSpriteName, "Sprite names use lowercase letters, digits and dashes.")
      .optional(),
  })
  .strict();

const resourceSchema = z.object({
  spriteName: z.string(),
  key: z.string(),
  adopted: z.boolean(),
});
type SpriteResource = z.infer<typeof resourceSchema>;

/** Stable, valid Sprite name for a create key. */
export function spriteNameForKey(key: string): string {
  return `bb-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define(SETTINGS);

  async function resolve(): Promise<{ ok: true; value: Resolved } | { ok: false; message: string }> {
    const raw = (await settings.get()) as Record<string, unknown>;
    const token = typeof raw.spritesToken === "string" ? raw.spritesToken.trim() : "";
    if (token.length === 0) {
      return { ok: false, message: "Set spritesToken in the Sprites plugin settings." };
    }
    const clientId = typeof raw.tailscaleOAuthClientId === "string" ? raw.tailscaleOAuthClientId.trim() : "";
    const clientSecret =
      typeof raw.tailscaleOAuthClientSecret === "string" ? raw.tailscaleOAuthClientSecret.trim() : "";
    if ((clientId.length === 0) !== (clientSecret.length === 0)) {
      return {
        ok: false,
        message: "Set both tailscaleOAuthClientId and tailscaleOAuthClientSecret, or neither.",
      };
    }
    const tags = String(raw.tailscaleTags ?? "tag:sprite")
      .split(",")
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
    if (clientId.length > 0 && (tags.length === 0 || !tags.every((tag) => /^tag:[a-z0-9-]+$/iu.test(tag)))) {
      return { ok: false, message: "tailscaleTags must be tags such as tag:sprite." };
    }
    const idleMinutes = Number(raw.idleMinutes ?? 10);
    if (!Number.isInteger(idleMinutes) || idleMinutes < 0 || idleMinutes > 24 * 60) {
      return { ok: false, message: "idleMinutes must be a whole number from 0 to 1440." };
    }
    return {
      ok: true,
      value: {
        token,
        tailnet: clientId.length > 0 ? { clientId, clientSecret, tags } : null,
        idleMs: idleMinutes === 0 ? null : idleMinutes * 60_000,
      },
    };
  }

  async function requireSettings(): Promise<Resolved> {
    const resolved = await resolve();
    if (!resolved.ok) throw new Error(resolved.message);
    return resolved.value;
  }

  function executorFor(client: SpritesClient, spriteName: string): MachineExecutor {
    return {
      exec: (request) =>
        client.exec(spriteName, {
          command: request.command,
          stdin: request.stdin,
          timeoutMs: request.timeoutMs,
          signal: request.signal,
          onOutput: request.onOutput,
        }),
    };
  }

  // ---- Holding Sprites awake while bb uses them --------------------------

  const holds = new Map<string, AbortController>();

  function startHold(hostId: string, spriteName: string): void {
    if (holds.has(hostId)) return;
    const controller = new AbortController();
    holds.set(hostId, controller);
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const { token } = await requireSettings();
          await new SpritesClient(token).hold(spriteName, HOLD_SECONDS, controller.signal);
        } catch (error) {
          if (controller.signal.aborted) return;
          bb.log.warn(`Could not hold Sprite ${spriteName} awake: ${errorMessage(error)}`);
          await new Promise((done) => setTimeout(done, 5_000));
        }
      }
    })();
  }

  function stopHold(hostId: string): void {
    holds.get(hostId)?.abort();
    holds.delete(hostId);
  }

  bb.onDispose(() => {
    for (const controller of holds.values()) controller.abort();
    holds.clear();
  });

  // ---- Idle tracking ------------------------------------------------------

  const idleKey = (hostId: string) => `idle/${hostId}`;
  const bumpIdle = (hostId: string) => bb.storage.kv.set(idleKey(hostId), Date.now());

  async function ownsActive(hostId: string): Promise<boolean> {
    const host = await bb.sdk.hosts.get({ hostId }).catch(() => null);
    return host?.machineProviderId === PROVIDER_ID && host.lifecycle.phase === "active";
  }

  bb.events.on("experimental_thread.events", async ({ thread }) => {
    if (thread.status !== "starting" && thread.status !== "active") return;
    if (thread.environmentId === null) return;
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    if (await ownsActive(environment.hostId)) await bumpIdle(environment.hostId);
  });
  bb.events.on("experimental_terminal.input", async ({ terminal }) => {
    if (await ownsActive(terminal.hostId)) await bumpIdle(terminal.hostId);
  });

  bb.background.schedule("sleep-idle-sprites", "* * * * *", async () => {
    const resolved = await resolve();
    if (!resolved.ok || resolved.value.idleMs === null) return;
    const idleMs = resolved.value.idleMs;
    for (const host of await bb.sdk.hosts.list()) {
      if (host.machineProviderId !== PROVIDER_ID || host.lifecycle.phase !== "active") continue;
      try {
        const last = await bb.storage.kv.get<number>(idleKey(host.id));
        if (typeof last !== "number") {
          await bumpIdle(host.id);
          continue;
        }
        if (Date.now() < last + idleMs) continue;
        await bb.sdk.hosts.experimental_suspend({ hostId: host.id });
      } catch (error) {
        if (hasErrorCode(error, "machine_busy")) continue;
        bb.log.warn(`Could not put ${host.id} to sleep: ${errorMessage(error)}`);
      }
    }
  });

  // ---- Provider -----------------------------------------------------------

  async function prepare(
    client: SpritesClient,
    settingsValue: Resolved,
    resource: SpriteResource,
    report: PluginMachineProviderProgress,
    signal: AbortSignal,
  ): Promise<string> {
    if (settingsValue.tailnet !== null) {
      await ensureTailnet({
        client,
        spriteName: resource.spriteName,
        tailnet: settingsValue.tailnet,
        report,
        signal,
      });
    }
    const started = Date.now();
    const { hostId } = await bb.experimental_machines.bootstrap({
      key: resource.key,
      executor: executorFor(client, resource.spriteName),
      report,
      signal,
    });
    report.log(`bb daemon connected in ${Date.now() - started} ms\n`);
    await bumpIdle(hostId);
    startHold(hostId, resource.spriteName);
    return hostId;
  }

  async function stopDaemon(client: SpritesClient, spriteName: string, signal: AbortSignal) {
    await client
      .exec(spriteName, {
        command: ["bash", "-c", "pkill -f 'bb-app host-daemon' || true"],
        timeoutMs: 30_000,
        signal,
      })
      .catch(() => undefined);
  }

  bb.experimental_environments.register({
    id: PROVIDER_ID,
    displayName: "Sprite",
    description: "Create a project checkout on a new Fly.io Sprite.",
    icon: ICON,
    machineProviderId: PROVIDER_ID,
    environmentProviderId: "project-checkout",
  });

  bb.experimental_machines.register({
    id: PROVIDER_ID,
    displayName: "Sprite",
    description: "A Fly.io Sprite: a persistent Linux VM that sleeps when idle and wakes in under a second.",
    icon: ICON,
    ephemeral: false,
    inputs: inputsSchema,
    async availability() {
      const resolved = await resolve();
      return resolved.ok
        ? { status: "available" }
        : { status: "setup-required", message: resolved.message };
    },
    async create({ inputs, key, checkpoint, report, signal }) {
      try {
        const value = await requireSettings();
        const client = new SpritesClient(value.token);
        const adopted = inputs?.spriteName !== undefined;
        const spriteName = inputs?.spriteName ?? spriteNameForKey(key);
        report.step(adopted ? `Attaching Sprite ${spriteName}` : `Creating Sprite ${spriteName}`);
        const existing = await client.get(spriteName, signal);
        if (existing === null) {
          if (adopted) throw new Error(`No Sprite named ${spriteName} in this org.`);
          await client.create(spriteName, signal);
        }
        const resource: SpriteResource = { spriteName, key, adopted };
        await checkpoint(resource);
        await prepare(client, value, resource, report, signal);
        return { status: "created", name: `Sprite ${spriteName}`, resource };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", message: errorMessage(error) };
      }
    },
    async reconcileCleanup({ key, signal }) {
      try {
        const value = await requireSettings();
        await new SpritesClient(value.token).delete(spriteNameForKey(key), signal);
        return { status: "removed" };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", message: errorMessage(error) };
      }
    },
    async suspend({ hostId, resource, signal }) {
      const parsed = resourceSchema.parse(resource);
      stopHold(hostId);
      const value = await requireSettings();
      // Stop the daemon so it is not frozen mid-connection; the Sprite then
      // pauses on its own once this exec ends. Its disk, Tailscale state and
      // checkout stay as they are.
      await stopDaemon(new SpritesClient(value.token), parsed.spriteName, signal);
      return { resource: parsed };
    },
    async resume({ resource, checkpoint, report, signal }) {
      const parsed = resourceSchema.parse(resource);
      const value = await requireSettings();
      const client = new SpritesClient(value.token);
      report.step(`Waking Sprite ${parsed.spriteName}`);
      if ((await client.get(parsed.spriteName, signal)) === null) {
        throw new Error(`Sprite ${parsed.spriteName} no longer exists.`);
      }
      await checkpoint(parsed);
      await prepare(client, value, parsed, report, signal);
      return { resource: parsed };
    },
    async remove({ hostId, resource, signal }) {
      try {
        const parsed = resourceSchema.parse(resource);
        stopHold(hostId);
        await bb.storage.kv.delete(idleKey(hostId));
        const value = await requireSettings();
        const client = new SpritesClient(value.token);
        if ((await client.get(parsed.spriteName, signal)) === null) return { status: "removed" };
        await stopDaemon(client, parsed.spriteName, signal);
        if (value.tailnet !== null) await leaveTailnet(client, parsed.spriteName, signal);
        if (!parsed.adopted) await client.delete(parsed.spriteName, signal);
        return { status: "removed" };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", message: errorMessage(error) };
      }
    },
  });

  // Hold already-running Sprites awake again after a reload or restart.
  for (const host of await bb.sdk.hosts.list()) {
    if (host.machineProviderId !== PROVIDER_ID || host.lifecycle.phase !== "active") continue;
    const stored = await bb.experimental_machines.getResource(host.id);
    const parsed = resourceSchema.safeParse(stored);
    if (parsed.success) {
      await bumpIdle(host.id);
      startHold(host.id, parsed.data.spriteName);
    }
  }

  const loaded = await resolve();
  if (!loaded.ok) {
    bb.status.needsConfiguration(loaded.message);
    return;
  }
  try {
    await new SpritesClient(loaded.value.token).ping(AbortSignal.timeout(15_000));
  } catch (error) {
    bb.status.needsConfiguration(errorMessage(error));
  }
}
