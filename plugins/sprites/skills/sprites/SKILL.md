---
name: sprites
description: Create, attach, sleep and remove bb machines on Fly.io Sprites with the Sprites plugin, and diagnose Sprite enrollment or tailnet problems.
---

# Sprites machines

- New machine plus checkout: choose the **Sprite** environment, or
  `bb machine create --provider sprite`.
- Attach an existing Sprite (never deleted by bb):
  `bb machine create --provider sprite --machine-inputs '{"spriteName":"<name>"}'`.
- Sleep now: `bb machine suspend <host>`; wake: `bb machine resume <host>`.
  The plugin also suspends after `idleMinutes` without thread or terminal activity.
- Remove: `bb machine remove <host>` deletes Sprites bb created (`bb-<hash>`)
  and only detaches attached ones.
- Settings: `bb plugin config sprites`. Never print `spritesToken` or the
  Tailscale client secret.
- Logs: `bb plugin logs sprites`; machine progress: `bb machine show <host>`.

Failure hints:
- "Machine bootstrap command failed" with a curl error: the Sprite cannot reach
  the bb server. If the server is tailnet-only, set the Tailscale OAuth
  settings; the client must own `tailscaleTags` in the tailnet policy.
- "Tailscale did not create an auth key": the OAuth client lacks the
  `auth_keys` scope or does not own the tags.
- Sprites only stay awake while an exec is running; the plugin holds one per
  active machine. If a Sprite keeps sleeping mid-turn, check the plugin log for
  "Could not hold Sprite".
