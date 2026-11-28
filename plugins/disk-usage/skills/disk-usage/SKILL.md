---
name: disk-usage
description: Find what is using disk space and suggest cleanups. Use when the user asks what is filling the disk, how to free space, or to review large folders.
---

# Disk Usage

The user may attach a folder from the Disk Usage panel (an @-mention); its sizes arrive with the message, so answer from them and never rescan just to talk about it. Scans are cached, so reading more is instant too. Use the tools, or the CLI with the same cache:

- `disk_usage_view` (or `bb disk-usage show [PATH] --depth 2 --top 20`): largest folders, plus the largest files with `--top`. The header says when the scan ran.
- `bb disk-usage refresh PATH`: rescan only when the cache is stale or the user asks. Inside a cached scan, only that folder is replaced. Home takes ~10–60 s.
- `bb disk-usage clear [PATH|--all]`: drop cached scans. `bb disk-usage list` shows what is cached.
- `disk_usage_scan`: start a background scan the human can watch in the Disk Usage panel.

On macOS, privacy-protected folders (Photos, Messages, Mail, Desktop, Documents, Downloads, app containers) show as `[skipped]`. Reading them can raise a permission dialog on an unattended screen. Do not try to read them another way (du, ls, find). If one matters, tell the human; they can press "Scan anyway" in the panel.

You never delete. Call `disk_usage_suggest` to add exact paths from the scan to the user's delete set, and give each a specific reason: what it is, why removing it is safe, and how it comes back (for example "Xcode DerivedData: build cache, rebuilt on next build"). The human reviews the delete set in the panel and removes everything in it with one button. Good candidates are regenerable caches (`~/Library/Caches/*`, DerivedData, `node_modules` in inactive projects, `.venv`, `target/`, Docker images, old simulators), old installers and duplicate downloads. Do not suggest app bundles in use, the user's documents, or anything you cannot explain.

Sizes are allocated bytes. Hard links count once. APFS clones count in full in every copy, so copied folders can look bigger than the space they actually use.
