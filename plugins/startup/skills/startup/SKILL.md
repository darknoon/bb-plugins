---
name: startup
description: Manage automatic bb startup on an enrolled macOS host. Use when the user asks whether bb starts after login, wants to enable or disable startup, inspect the LaunchAgent, or hand bb off to launchd supervision.
---

# bb Startup

Use `bb startup status` first. Commands use the primary host unless the user
names a different enrolled host, in which case pass `--host <host-id>`.

The same primary-host status and controls are available under BB Settings →
Extensions → Startup. The page polls only while visible and rechecks when BB
reconnects; it has no manual refresh button or persistent polling service. Its
restart/update button checks visible and hidden threads immediately before the
handoff. If any turns are running, it lists them and requires an explicit
**Restart anyway** confirmation because the restart interrupts active turns.

- `bb startup enable` installs the LaunchAgent and schedules an immediate
  managed handoff.
- `bb startup enable --no-handoff` stages it without loading a competing job
  while an unmanaged bb is still running.
- `bb startup handoff` schedules the managed restart after a staged enable.
- `bb startup disable` schedules launchd unload and removes only files carrying
  the plugin's ownership marker.
- `bb startup pin [installed|latest|<version>]` shows or sets the bb version a
  managed start runs. The default, `installed`, runs the in-app-installed
  bb-app from `~/.bb/app-versions` with Node and falls back to npx only if it is
  missing. Setting it does not restart bb.
- `bb startup daemon` stages a LaunchDaemon so bb starts after boot without a
  desktop login, and prints sudo commands for a human. Never run those sudo
  commands yourself; relay them and the risks (locked login keychain, no
  desktop browser or automation, FileVault cold boots still need the password).

The LaunchAgent is login-time: provider credentials stored in the macOS login
keychain are available after login. Report that a FileVault reboot still needs a
disk unlock and a macOS login before the LaunchAgent can run; the optional
LaunchDaemon needs only the disk unlock but cannot read the locked login
keychain. The README has the `sudo fdesetup authrestart` test procedure.
