import type { PluginMachineProviderProgress } from "@get-bb/plugin-sdk/machine-provider";
import type { SpritesClient } from "./sprites-client.js";

const API = "https://api.tailscale.com/api/v2";
const KEY_EXPIRY_SECONDS = 300;

export interface TailnetSettings {
  clientId: string;
  clientSecret: string;
  tags: string[];
}

/**
 * A fresh auth key for one join: single use, ephemeral, pre-approved, tagged
 * and valid for five minutes. Agents in the Sprite have sudo and can read
 * anything that reaches it, so only a key the join spends is sent there.
 */
export async function mintAuthKey(
  tailnet: TailnetSettings,
  signal: AbortSignal,
): Promise<string> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const tokenResponse = await fetch(`${API}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: tailnet.clientId,
      client_secret: tailnet.clientSecret,
      grant_type: "client_credentials",
    }),
    signal: timeout,
  });
  if (!tokenResponse.ok) {
    throw new Error(
      `Tailscale refused the OAuth client (HTTP ${tokenResponse.status}). Check tailscaleOAuthClientId and tailscaleOAuthClientSecret.`,
    );
  }
  const { access_token: accessToken } = (await tokenResponse.json()) as {
    access_token?: unknown;
  };
  if (typeof accessToken !== "string") {
    throw new Error("Tailscale returned no OAuth access token.");
  }
  const keyResponse = await fetch(`${API}/tailnet/-/keys`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capabilities: {
        devices: {
          create: {
            reusable: false,
            ephemeral: true,
            preauthorized: true,
            tags: tailnet.tags,
          },
        },
      },
      expirySeconds: KEY_EXPIRY_SECONDS,
      description: "bb Sprite",
    }),
    signal: timeout,
  });
  if (!keyResponse.ok) {
    let detail = "";
    try {
      const body = (await keyResponse.json()) as { message?: unknown };
      if (typeof body.message === "string") detail = `: ${body.message.slice(0, 200)}`;
    } catch {
      // Status alone.
    }
    throw new Error(
      `Tailscale did not create an auth key (HTTP ${keyResponse.status}${detail}). The OAuth client needs the auth_keys scope and must own ${tailnet.tags.join(", ")}.`,
    );
  }
  const { key } = (await keyResponse.json()) as { key?: unknown };
  if (typeof key !== "string" || !key.startsWith("tskey-auth-")) {
    throw new Error("Tailscale returned no auth key.");
  }
  return key;
}

/** Tailscale hostnames: letters, digits and dashes, at most 63 characters. */
export function tailnetHostname(spriteName: string): string {
  return `sprite-${spriteName}`.slice(0, 63).replace(/-+$/u, "");
}

// Sprites are Firecracker VMs with a real TUN device and passwordless sudo, so
// tailscaled runs in normal kernel mode and MagicDNS names resolve for every
// process. State lives on the Sprite's disk, which survives sleep.
const STATE_SCRIPT = `set -eu
if ! command -v tailscaled >/dev/null 2>&1; then
  echo "Installing Tailscale"
  curl -fsSL https://tailscale.com/install.sh | sh >/tmp/bb-tailscale-install.log 2>&1 || { tail -20 /tmp/bb-tailscale-install.log; exit 1; }
fi
if ! pgrep -x tailscaled >/dev/null 2>&1; then
  sudo mkdir -p /var/lib/tailscale
  sudo sh -c 'nohup tailscaled --state=/var/lib/tailscale/tailscaled.state >/var/log/bb-tailscaled.log 2>&1 &'
  i=0
  while [ ! -S /var/run/tailscale/tailscaled.sock ] && [ $i -lt 50 ]; do sleep 0.2; i=$((i+1)); done
fi
st() {
  sudo tailscale status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let d={};try{d=JSON.parse(s)}catch{}const b=d.BackendState||"none";process.stdout.write(b==="Running"&&(d.Self||{}).Online?"online":b)})'
}
# Just after a wake the node is logged in but still reconnecting; wait for it
# instead of joining again as a new device.
i=0; s=$(st)
while [ "$s" != online ] && { [ "$s" = Running ] || [ "$s" = Starting ] || [ "$s" = NoState ]; } && [ $i -lt 30 ]; do
  sleep 0.5; i=$((i+1)); s=$(st)
done
echo; echo "state=$s"
`;

const JOIN_SCRIPT = `set -eu
hostname="$1"
umask 077
keyfile=$(mktemp)
trap 'rm -f "$keyfile"' EXIT
cat >"$keyfile"
sudo tailscale up --reset --auth-key="file:$keyfile" --hostname="$hostname" --accept-dns=true --timeout=90s
i=0
until sudo tailscale status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s);process.exit(d.BackendState==="Running"&&(d.Self||{}).Online?0:1)})'; do
  i=$((i+1)); [ $i -lt 60 ] || { echo "Tailscale did not come online" >&2; exit 1; }
  sleep 1
done
echo "Joined the tailnet as $hostname"
`;

/** Makes sure the Sprite is on the tailnet, joining with a fresh key if not. */
export async function ensureTailnet(options: {
  client: SpritesClient;
  spriteName: string;
  tailnet: TailnetSettings;
  report: PluginMachineProviderProgress;
  signal: AbortSignal;
}): Promise<void> {
  const { client, spriteName, report, signal } = options;
  report.step("Connecting the Sprite to your tailnet");
  let output = "";
  const check = await client.exec(spriteName, {
    command: ["bash", "-c", STATE_SCRIPT],
    timeoutMs: 180_000,
    signal,
    onOutput: (chunk) => {
      output += chunk;
    },
  });
  const state = /state=(\S+)/u.exec(output)?.[1] ?? "none";
  if (check.exitCode !== 0) {
    throw new Error(`Could not start Tailscale on the Sprite:\n${output.trim().slice(-1500)}`);
  }
  if (state === "online") {
    report.log("Tailscale already online\n");
    return;
  }
  const key = await mintAuthKey(options.tailnet, signal);
  let joinOutput = "";
  const joined = await client.exec(spriteName, {
    command: ["bash", "-c", JOIN_SCRIPT, "bb-tailnet-join", tailnetHostname(spriteName)],
    stdin: key,
    timeoutMs: 180_000,
    signal,
    onOutput: (chunk) => {
      joinOutput += chunk;
      report.log(chunk);
    },
  });
  if (joined.exitCode !== 0) {
    throw new Error(`The Sprite could not join the tailnet:\n${joinOutput.trim().slice(-1500)}`);
  }
}

/** Best effort: removes the Sprite's node from the tailnet before deletion. */
export async function leaveTailnet(
  client: SpritesClient,
  spriteName: string,
  signal: AbortSignal,
): Promise<void> {
  await client
    .exec(spriteName, {
      command: ["bash", "-c", "command -v tailscale >/dev/null && sudo tailscale logout || true"],
      timeoutMs: 20_000,
      signal,
    })
    .catch(() => undefined);
}
