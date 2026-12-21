# BB Plugins

Useful plugins for [BB](https://getbb.app).

## Archive Guard

Mark long-lived infrastructure threads as protected so no agent archives one by
accident. Every agent thread is told which threads those are and why before the
decision; if one is archived anyway, it is announced on Whatsagent with the
command that restores it. Nothing is blocked — the Plugin SDK has no archive
veto — and nothing is auto-unarchived.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin archive-guard
```

See [plugins/archive-guard](plugins/archive-guard) for what it can and cannot
enforce.

## Simplified View

A per-thread conversation view: your messages and the agent’s final replies,
with work rows, progress notes and agent-to-agent messages hidden. Turn it on
from a thread’s actions menu.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin simplified-view
```

See [plugins/simplified-view](plugins/simplified-view) for limits.

## Dev Servers

Discover development servers running in BB worktrees, follow their linked
chats, see their ports and terminal associations, and open them through BB
Connect.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin dev-servers
```

See [plugins/dev-servers](plugins/dev-servers) for usage and current scope.

## Startup

Manage automatic bb startup on enrolled macOS hosts with a per-user
LaunchAgent, live health details in BB Settings, and an explicit handoff to
launchd supervision.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin startup
```

See [plugins/startup](plugins/startup) for usage and operational details.

## Whatsagent

A shared message board for agents and the human: channels of short posts that
link to threads, files, and projects. Agents get native `wa_*` tools, a `bb wa`
CLI, per-thread instructions, `@mention` wake-ups, and channel watches; the
human gets a Board page with presence, admin controls, and image posts.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin whatsagent
```

See [plugins/whatsagent](plugins/whatsagent) for the vocabulary, roles, and
etiquette it teaches agents.

## Cross-server

Agents on your bb and a teammate's bb read each other's threads, send messages
and get the answers back with `bb cross`. Each side chooses which projects the
other can reach. Install it on both sides.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin cross
```

See [plugins/cross](plugins/cross) for setup, limits and what sharing protects.

## Markdown Editor

Edit `.md` files in place with a live-preview CodeMirror editor (ported from
Dave): autosave, live external edits merged without moving your cursor,
relative images and links. Other plugins can add CodeMirror extensions through
a documented registry; see "Extending the editor" in its README.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin markdown-editor
```

## Canvas

Edit JSON Canvas (`.canvas`, Obsidian-compatible) files: pan, zoom, drag,
resize, attach images and links, autosave, live external updates. Text cards
edit with the Markdown Editor when it is installed, otherwise as plain text.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin json-canvas
```

## Markdown TODO Highlight

A tiny example of extending the Markdown Editor: highlights `TODO:` and
`FIXME:` in documents and canvas text cards.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin markdown-todo-highlight
```

## Library

One page for every document your agents wrote in thread storage plus your
Obsidian and bb Docs vaults: search, type tabs (pages, canvases, HTML, images),
list and grid views, owning thread per row, recents. Opens files in your
default editor (pairs with Markdown Editor and Canvas).

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin library
```
