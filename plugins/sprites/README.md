# Sprites

Run bb threads on [Fly.io Sprites](https://sprites.dev): persistent Linux VMs
that keep their disk and running processes while asleep and wake in well under
a second.

- **New thread on a Sprite:** pick **Sprite** in the environment picker. bb
  creates a Sprite named `bb-<hash>`, joins it to your tailnet, installs the bb
  daemon and checks the project out.
- **Attach an existing Sprite:** `bb machine create --provider sprite
  --machine-inputs '{"spriteName":"my-box"}'`. bb never deletes an attached
  Sprite; removing the machine only stops bb's daemon on it and leaves the
  tailnet.
- **Sleep:** while a thread or terminal is active the plugin holds the Sprite
  awake by keeping one `sleep 50` exec running (an open connection from inside
  the Sprite does not count as activity). After `idleMinutes` (default 10) of no
  activity bb suspends the machine: the plugin stops the daemon and releases
  the hold, and the Sprite sleeps on its own. No snapshot is taken; disk,
  checkout and Tailscale state stay on the Sprite. Resume wakes it with an exec
  and restarts the daemon.
- Sprites are persistent machines (`ephemeral: false`): bb does not delete a
  Sprite when its last thread goes away. Remove it with `bb machine remove`.

## Settings

| Setting | |
| --- | --- |
| `spritesToken` (secret) | Sprites API token for the org the Sprites live in. |
| `tailscaleOAuthClientId`, `tailscaleOAuthClientSecret` (secret) | Optional OAuth client with the `auth_keys` scope that owns the tags below. Needed when the bb server is reachable only on the tailnet. |
| `tailscaleTags` | Tags for Sprite devices, default `tag:sprite`. |
| `idleMinutes` | Minutes of inactivity before a Sprite sleeps; 0 never. |

Each join uses a fresh single-use, ephemeral, pre-approved auth key that
expires in five minutes, so no reusable Tailscale credential reaches the
Sprite. Sprites have a real TUN device, so tailscaled runs in kernel mode and
MagicDNS names resolve normally.

## Measured (Sprites 1, 2026-12-08)

- Wake from sleep: 0.17–0.27 s for an exec round trip.
- A Sprite pauses ~15–30 s after its last exec, even with an open outbound
  TCP heartbeat; the connection itself survived ~2 minutes asleep.
- Background processes survive sleep (frozen, then continue).
