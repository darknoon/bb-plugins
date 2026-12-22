# Disk Usage

A DaisyDisk-style sunburst of disk usage in the bb sidebar. Click a segment to go into that folder; click the center to go back up. While a scan runs, the panel shows a progress bar, file/folder/byte counters, elapsed time and the folder being read.

Scanning is done by `diskscan`, a small Rust core in `core/` (parallel walk, about 3.6M files in 20 s). Allocated sizes are counted, and hard links count once. Files under 256 KB are grouped per folder to keep memory bounded.

On a macOS host, privacy-protected folders (Photos, Messages, Mail, Safari, Desktop, Documents, Downloads, app containers, iCloud, …; see `core/src/guard.rs`) are never listed, because listing them can raise a permission dialog. They show as "not read", each with a "Scan anyway" button. On other hosts, only virtual filesystems are skipped.

Agents read the scan with `disk_usage_view` and propose deletions with `disk_usage_suggest`. They cannot delete anything. Suggestions appear in the panel with their reason and source thread; you choose Trash, Delete (two-step confirm) or Dismiss.

## Cached CLI

Scans are cached in `~/Library/Caches/diskscan/` (or `~/.cache/diskscan`). The panel, `bb disk-usage …` and the standalone binary all share this cache:

    bb disk-usage show [PATH] [--depth N] [--top N] [--json]   # from cache; scans only if nothing covers PATH
    bb disk-usage refresh [PATH]                               # rescan (only that folder, if inside a cached scan)
    bb disk-usage clear [PATH | --all]
    bb disk-usage list

## Build

    npm run build:core   # cargo build --release → bin/diskscan (needs rustup)
    bb plugin build . && bb plugin install path:$PWD

`build:core` removes the old binary before copying. Overwriting a binary in place makes macOS kill the new process (SIGKILL), because of its cached code signature.

## Other machines

The scope menu lists every machine bb is connected to. The server scans its own machine directly. For any other machine it calls the plugin's host entry (`host.ts`) on that machine's daemon. On first use, the server pushes that machine's scanner build into the plugin's data folder there and checks its sha256.

- macOS arm64 uses `bin/diskscan`.
- Linux x86_64 uses `bin/diskscan-linux-x64`. Build it on a Linux x86_64 machine with `cargo build --release` in `core/`, then copy `target/release/diskscan` to `bin/diskscan-linux-x64`.

The delete set is kept per machine. Agent tools take an optional `machine` name.
