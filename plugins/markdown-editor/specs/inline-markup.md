# Hide / Reveal

Cursor-dependent showing and hiding of markup characters across the editor.

## Principle

When the cursor is far from a markup span, markers collapse to zero width — the user sees rendered output. When the cursor touches or enters a span, markers reappear so the user can edit the raw markdown. This matches Obsidian's "live preview" behavior.

## What gets hidden

| Element                          | Markers hidden                | Revealed when cursor touches…             |
| -------------------------------- | ----------------------------- | ----------------------------------------- |
| **Bold** `**text**`              | `**` open/close               | The `StrongEmphasis` node                 |
| _Italic_ `*text*`                | `*` or `_` open/close         | The `Emphasis` node                       |
| **_Bold italic_**                | `***` open/close              | The outermost `Emphasis`/`StrongEmphasis` |
| ~~Strikethrough~~                | `~~` open/close               | The `Strikethrough` node                  |
| `inline code`                    | `` ` `` open/close            | The `InlineCode` node                     |
| `# Heading`                      | `# ` prefix                   | The `ATXHeading` node                     |
| `[[wikilink]]`                   | `[[` and `]]`                 | The `WikiLink` node                       |
| `[[target\|alias]]`              | `[[`, `\|`, `]]`              | The `WikiLink` node                       |
| `![[embed]]`                     | `![[` and `]]`                | The `WikiEmbed` node                      |
| `[text](url)`                    | `[`, `](`, `)`, URL           | The `Link` node                           |
| `![alt](url)`                    | `![`, `](`, `)`, URL          | The `Image` node                          |
| List markers `- `, `* `, `1. `   | The marker text               | The `ListItem` line                       |
| Task markers `- [ ] ` / `- [x] ` | Marker → rendered checkbox    | The `ListItem` line                       |
| `> ` blockquote marker           | `> ` prefix                   | The `Blockquote` node                     |
| Table `\| … \| … \|`             | Raw text → rendered `<table>` | The `Table` node                          |
| `---` horizontal rule            | `---` → rendered `<hr>`       | The `HorizontalRule` line                 |

## What is NOT hidden

- **Fenced code blocks** — always shown as-is (language tag, backticks, content). No hiding.
- **Hashtags** — `#` mark stays visible (blue pill styling). No hiding.

## "Touching" definition

A node is "touched" when any cursor or selection range overlaps its span:

```
cursor.from <= node.to && node.from <= cursor.to
```

For multi-cursor / multi-selection, any range touching reveals the node.

## Implementation

### ViewPlugin approach

A single `ViewPlugin` (or integrated into the existing `extraStyling` plugin) that:

1. On every update where selection, doc, or tree changes: rebuild decorations
2. Walk the visible syntax tree
3. For each markup mark node (leaf nodes ending in `Mark`, `HeaderMark`, URL nodes inside links, etc.):
   - Check if any cursor/selection touches the **parent** formatting node
   - If NOT touched → add `Decoration.mark({ class: "cm-md-hide" })`
   - If touched → no hide decoration (existing muted styling from HighlightStyle remains)

### CSS

```css
.cm-md-hide {
  font-size: 0;
  overflow: hidden;
}
```

This collapses markers to zero width. The text remains in the document — cursor movement passes through naturally. No `atomicRanges` needed.

NOT `Decoration.replace` — that removes text from the document model and breaks cursor behavior.

### Rebuild triggers

Decorations must rebuild when:

- `update.selectionSet` — cursor moved
- `update.docChanged` — content changed
- `syntaxTree(state) !== syntaxTree(startState)` — tree reparsed

### goalColumn preservation

The hide/reveal engine must NEVER dispatch a selection change. It only adds/removes decorations. This means `goalColumn` (used by vertical arrow movement) is preserved automatically — CM6 manages it internally based on actual selection dispatches.

## Nesting

Nested markup (`***bold italic***`, `**bold with *italic* inside**`) reveals the **outermost** span's markers when the cursor touches any part of the nested structure. Each nesting level applies its own styling additively.

Implementation: when checking if a mark should be hidden, walk up from the mark to find its formatting parent, then check if that parent (or any ancestor formatting node) is touched.

## Text cursor behaviour

- **Horizontal arrows**: cursor moves through hidden markers naturally (they're zero-width text, not atomic blocks)
- **Vertical arrows**: `goalColumn` preserved (engine never dispatches selections)
- **Click**: places cursor → triggers reveal via standard selection update
- **Selection**: dragging across hidden markers includes them in the selection. Copy/paste gets raw markdown.

## Edge cases

- Empty markup (`****`, `____`) — markers are adjacent. Still hide/reveal. Rendered: empty styled span.
- Markers at line boundaries — hide/reveal normally.
- Escaped markers (`\*not italic\*`) — not parsed as markup by lezer. No hiding, no styling.
- Partial/unmatched markers (`**unclosed`) — not parsed as markup. Literal text.

## Phasing

Start with inline markup (bold, italic, strikethrough, inline code, headings) — these are pure CSS hide with no widget swapping. Then extend to links, wikilinks, lists, tables, HR which involve more complex reveal/hide (widget visibility toggling, list bullet replacement, etc.).
