---
name: library
description: Find docs, canvases, HTML pages and images saved in any thread's storage or in the user's local vaults with the `bb library` CLI. Use when asked to find a doc an agent wrote earlier, or what's in the Library page.
---

# Library

The Library plugin indexes this bb server's thread storage (every thread's
saved docs, canvases, HTML pages and images) plus local folder and Obsidian
vaults. Repo clones, `node_modules`, build output and dot-folders are skipped.

- `bb library search <text> [--kind markdown|canvas|html|image] [--json]` —
  match titles, paths, previews and owning thread titles; newest first. Prints
  each file's absolute path, so read it with normal tools.
- `bb library status [--json]` — item count, sources and last scan time.
- `bb library rescan` — re-walk every source.

The user opens the page from the sidebar (Library). Files open in bb's side
panel with their default editor. Vault folders come from Obsidian's config,
bb Docs vaults, and the plugin's "More folders" setting
(`bb plugin config library`).
