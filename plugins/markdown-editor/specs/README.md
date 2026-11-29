# md-editor specs

Behavior specifications for `@prefix/md-editor`, a CodeMirror 6 markdown editor with Obsidian-style live preview.

## Design principles

- **Match Obsidian's editing feel.** Markup collapses when the cursor leaves; reveals on touch. The small reflow from collapsing is the intended look.
- **Use CM6 idioms.** `StateField<DecorationSet>`, `atomicRanges`, `syntaxTree()`, viewport-scoped decoration. No keymap hacks for navigation.
- **Preserve `goalColumn`.** Vertical arrow movement must thread goal column through hidden markup. Never dispatch a bare `EditorSelection.single(pos)` that drops it.
- **Viewport-scoped rebuilds.** Only decorate `visibleRanges`. Full-doc tree walks are a bug.

## Specs

Each spec is a living document describing the expected behavior for a feature area. Code doesn't need to map 1:1 to specs — the hide/reveal engine is shared infrastructure that multiple specs rely on.

| Spec                                            | Description                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| [inline-markup](inline-markup.md)               | Bold, italic, strikethrough, inline code — marker hiding and reveal |
| [headings](headings.md)                         | ATX heading rendering, `#` collapse, font sizing                    |
| [links](links.md)                               | Markdown links, autolinks — collapse and reveal                     |
| [code-blocks](code-blocks.md)                   | Fenced code blocks, syntax highlighting, language labels            |
| [lists](lists.md)                               | Bullets, ordered lists, task checkboxes, nesting                    |
| [blockquotes](blockquotes.md)                   | Quote rendering, border styling                                     |
| [cursor-and-selection](cursor-and-selection.md) | Goal column, atomicRanges, selection across hidden regions          |
| [images](images.md)                             | Image preview widgets                                               |

## Shared infrastructure

These aren't specs but implementation layers that multiple specs depend on:

- **Hide/reveal engine** — the `StateField<DecorationSet>` that hides markup outside the cursor and reveals on touch. Core of the live-preview behavior.
- **Parser extensions** — `@lezer/markdown` extensions for non-standard syntax (wikilinks, etc., future).
- **Theme** — base styles for rendered markdown (heading sizes, code background, link color).
