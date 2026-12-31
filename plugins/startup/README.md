# bb Startup

Portable macOS startup management for bb. The plugin installs a per-user
LaunchAgent on the selected enrolled host. It starts the bb version that is
already installed on the host, so a restart does not depend on npm or free disk
space. An optional LaunchDaemon starts bb after boot without a desktop login.

## Clean install

Requirements: macOS, Git, and a supported Node installation that includes
`npm` and `npx` (Node 22.19+, 24, or 26). Log in to providers first. For
GitHub, configure non-interactive credentials with `gh auth login` and
`gh auth setup-git`. For remote access, install and sign in to Tailscale.

In terminal A:

```sh
npx --yes bb-app@latest start
```

Leave it running. In terminal B:

```sh
npx --yes --package=bb-app@latest bb plugin install \
  git:https://github.com/darknoon/bb-plugins.git@main \
  --plugin startup --yes
npx --yes --package=bb-app@latest bb startup enable --no-handoff
npx --yes --package=bb-app@latest bb startup status
```

Confirm startup is enabled and any detected provider credential is accessible.
The LaunchAgent is staged but deliberately not started while the foreground bb
still owns the port.
Then open **Settings → Extensions → Startup** and select **Restart under
launchd**. On a fresh setup with no active turns, the CLI equivalent is:

```sh
npx --yes --package=bb-app@latest bb startup handoff
```

After bb reconnects, `bb startup status` should report
`Current runtime: launchd-managed`. The plugin uses the same Node installation
that bootstrapped bb, including nvm and versioned Homebrew installations. If
that installation is later replaced, startup resolves the new `node` and `npx`
from the user's login shell.

After a FileVault reboot, someone must still unlock the disk and log in to this
macOS account before the LaunchAgent and login keychain become available. To
start bb without the login, see [Start without a desktop login](#start-without-a-desktop-login).

```sh
bb startup status
bb startup enable
bb startup disable
bb startup pin [installed|latest|<version>]
bb startup daemon
```

Commands target bb's primary host by default. Use `--host <host-id>` to manage
another enrolled host. `enable` schedules a handoff from the current process to
launchd; use `--no-handoff` when staging or inspecting the setup first.

When enabled, the plugin also appears under BB Settings → Extensions → Startup.
That page polls the primary host while visible and shows LaunchAgent, current
runtime, login-keychain, Tailscale Serve, and managed-command health. Its
“Start bb at login” switch changes future-login startup without abruptly
stopping the current bb process. If startup is installed but the current bb is
unmanaged, the page offers a managed-restart action. When startup is healthy,
the same action restarts bb with the pinned version (and updates it when the
pin is `latest`). It checks all
visible and hidden threads immediately before scheduling; running threads are
listed and require an explicit **Restart anyway** confirmation.

The LaunchAgent runs after the macOS user logs in, so the login keychain is
available to bb's providers. It also reconciles `tailscale serve --bg 38886`
when starting bb, if the Tailscale CLI is installed.

A handoff pauses two seconds so the scheduling response can be delivered, then
stops the running bb. The settings page shows a spinner until the realtime
connection drops and returns, then reloads status.
The first handoff stops the foreground launcher and waits for both port 38886
and its runtime record to be released before loading the LaunchAgent. Managed
restarts use launchd's `KeepAlive`; crash-loop retries are throttled to 30
seconds and launchd allows 30 seconds for a clean exit.
When an already-loaded job is updated, launchd reads the new plist settings at
the next login; the plugin does not `bootout` a running bb just to reload them.

## Pinned bb version

`~/.bb/startup/start-bb.sh` used to run `npx --yes bb-app@latest start` on every
start. That made recovery after a crash depend on the npm registry and on free
disk space (an `ENOSPC` during that download leaves bb down). Startup now runs
an installed bb-app directly with Node:

| Pin | What a managed start runs |
| --- | --- |
| `installed` (default) | The bb-app that bb's in-app updater last installed, read from `current.packageRoot` in `~/.bb/bb-app-update.json` (for example `~/.bb/app-versions/0.52.1`). |
| `<version>`, e.g. `0.52.1` | `~/.bb/app-versions/<version>/node_modules/bb-app`, started with `--bundled` so that exact version runs. |
| `latest` | `npx --yes bb-app@latest start`, the previous behaviour. |

If the pinned install is missing, or was installed for a different Node ABI
than the Node that startup uses, the script falls back to npx (`bb-app@latest`
for `installed`, `bb-app@<version>` for an explicit pin) and writes the reason
to `~/.bb/logs/startup.stderr.log`.

```sh
bb startup pin            # show the pin and the command the next start runs
bb startup pin 0.52.1     # pin an exact installed version
bb startup pin installed  # follow in-app updates (default)
bb startup pin latest     # go back to npx bb-app@latest
```

The pin is stored in `~/.bb/startup/config.json`. Changing it rewrites
`start-bb.sh` if startup is enabled; the running bb is not restarted. The
settings page shows the pin and the resolved version under **bb version**.
With `installed`, bb's in-app updates still apply: bb-app's own launcher
switches to a newer in-app install when one is recorded.

## Start without a desktop login

The LaunchAgent lives in the user's GUI session, so it only runs after someone
logs in to the desktop. `bb startup daemon` stages a LaunchDaemon instead:

- It writes `~/.bb/startup/app.getbb.startup.daemon.plist` (label
  `app.getbb.startup.daemon`, `UserName` = the current user, `RunAtLoad`,
  `KeepAlive`) and refreshes `start-bb.sh`, which both jobs share. Logs go to
  `~/.bb/logs/startup.daemon.{stdout,stderr}.log`.
- It prints the exact `sudo` commands to install it into
  `/Library/LaunchDaemons`, hand over from the LaunchAgent, verify, and revert.
  **The plugin never runs sudo.** A human runs those commands on the host.
- `bb startup status` and the settings page then report the daemon, and
  `enable`/`handoff` refuse to run while it is installed, so two supervisors do
  not compete for port 38886.

Risks to accept before installing it:

- **Keychain.** With nobody logged in, the login keychain stays locked.
  Providers that read credentials from it (Claude Code's
  `Claude Code-credentials` item) fail until someone logs in. The start script
  keeps its keychain probe: it records `accessible`, `absent` or
  `inaccessible:<exit>` in `~/.bb/startup/keychain-status` and logs a warning.
  `bb startup status` shows it as **Claude keychain**. Check it after a
  no-login boot; providers that use file or environment credentials are not
  affected.
- **Desktop features.** The daemon runs outside the Aqua (GUI) session. The bb
  desktop browser, desktop browser automation, `open`, tools that need the
  screen, and macOS permission (TCC) prompts do not work for bb or its threads,
  even if someone logs in later. Use the LaunchAgent if you need them.
- **FileVault.** A cold boot, power loss or crash restart still stops at the
  FileVault unlock screen until someone enters the disk password. The daemon
  helps only once the disk is unlocked and nobody logs in to the desktop, for
  example after `sudo fdesetup authrestart`.

### Test procedure

Run this on the host in a maintenance window, with a person who can enter the
FileVault password if something goes wrong:

1. `bb startup daemon`, then run the printed install commands. Confirm
   `sudo launchctl print system/app.getbb.startup.daemon` shows `state = running`
   and `curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:38886/`
   prints `200`.
2. Restart with a one-time FileVault unlock: `sudo fdesetup authrestart`.
   Do not log in to the desktop afterwards.
3. Over SSH, confirm nobody is logged in to the GUI
   (`stat -f %Su /dev/console` prints `root`) and that bb answers:
   `curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:38886/`.
4. Check `bb startup status`: **Current runtime** should be `launchd-managed`,
   **LaunchDaemon** `installed … (loaded)`, and note what **Claude keychain**
   reports. Read `~/.bb/logs/startup.daemon.stderr.log` for the chosen bb-app
   and any fallback.
5. To roll back, run the printed revert commands.
