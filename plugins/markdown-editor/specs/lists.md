# Lists

Rendering and editing behavior for bullet lists, ordered lists, and task lists.

## Current state

| Feature              | Status                                                    |
| -------------------- | --------------------------------------------------------- |
| Bullet `- item`      | `- ` replaced with `•` when cursor away                   |
| Task `- [ ] item`    | `- ` hidden, `[ ]`/`[x]` replaced with clickable checkbox |
| Checked task styling | Strikethrough + muted color on text only (not checkbox)   |
| Ordered `1. item`    | Raw text passthrough, no rendering                        |
| Tab / Shift-Tab      | Indent / dedent                                           |

## Ordered list renumbering

### Problem

Markdown spec says ordered list numbers don't matter — only the first item's number sets the start. Renderers auto-increment. But we show raw source, so `1. 1. 1.` displays as three items all labeled "1."

Two approaches:

1. **Visual-only**: hide the raw number, show a computed counter via decoration
2. **Source rewrite**: fix the numbers in the document when the list changes

### Decision: source rewrite

Rewrite numbers in the document, matching Obsidian's live preview. Rationale:

- **No visual/source gap** — what you see is what's in the file
- **Copy-paste correct** — raw text has real numbers
- **Simpler rendering** — no counter decoration layer
- **Spec-compliant** — numbers are semantically ignored, so rewriting is lossless

### Scope

Renumbering applies to a single `OrderedList` node in the syntax tree. Each `OrderedList` is independent — a paragraph or other block between two lists means they're separate lists with separate numbering.

Unlike Obsidian, we do NOT continue numbering across list breaks:

```md
1. Alpha
2. Beta
3. Gamma

Some paragraph here.

1. Delta ← this is a new list, starts at 1
2. Epsilon
```

### Start number

The first item's number is preserved. If the user types `5. Foo` to start a list, subsequent items are 6, 7, 8… This is per the CommonMark spec (`start` attribute).

### When to renumber

Renumber on any document change that touches an `OrderedList` node:

- Typing a new list item
- Deleting a list item
- Reordering (cut/paste, drag)
- Indenting/dedenting (which can merge or split lists)

Implementation: a CM6 `TransactionFilter` or `updateListener` that detects changes overlapping ordered lists and dispatches a follow-up transaction to fix numbering.

### Hide/reveal behavior

Ordered list markers (`1. `, `2. `) follow the same pattern as bullet markers:

- **Cursor away**: hide the raw `1. ` text, show a styled number decoration
- **Cursor on line**: reveal the raw markdown

The decoration should match the visual style of native `<ol>` numbering — right-aligned numbers with a period, in muted foreground color.

### Edge cases

**Mixed nesting**: a bullet list containing an ordered sublist (or vice versa). Each `OrderedList` node renumbers independently.

```md
- Bullet
  1. Nested ordered ← starts at 1
  2. Nested ordered
- Another bullet
```

**Single item**: a one-item ordered list keeps its number as-is. No renumbering needed.

**Large start numbers**: `99. Item` → `100. Item` changes the marker width. The decoration should handle variable-width numbers.

## Bullet lists

### Current behavior (working)

- `- ` replaced with `•` via `cm-md-bullet` class (zero-width text + `::before` pseudo-element)
- Touch zone: line start through `- ` (marker + trailing space)
- Cursor in zone reveals raw `- `

### Nested bullets

Indentation is preserved by the underlying document. The `•` decoration applies at every nesting level. Indent depth comes from whitespace before the `ListMark` node.

## Task lists

### Current behavior (working)

- `- ` is hidden (not replaced with bullet) when the `ListItem` contains a `Task` child
- `[ ]` / `[x]` replaced with a clickable `<input type="checkbox">` widget
- Clicking the checkbox dispatches a transaction toggling `[ ]` ↔ `[x]`
- Checked tasks: `cm-md-task-checked` applied to text only (after `[x] `), giving strikethrough + muted color
- Touch zone for checkbox reveal: the `TaskMarker` node span

### Open questions

- Should clicking a checked task's text also uncheck it? (Obsidian doesn't do this)
- Should there be a hover state on the checkbox?
- Should Enter at end of a task item create a new `- [ ] ` item? (auto-continue)

## Auto-continue

Not yet implemented. When pressing Enter at the end of a list item:

- **Bullet**: insert `- ` on the new line
- **Ordered**: insert `N. ` with the correct next number
- **Task**: insert `- [ ] `
- **Empty item** (Enter on a line that's just `- ` or `1. `): remove the marker and exit the list

This is standard editor behavior (Obsidian, Notion, Google Docs all do it). Implement as a CM6 keybinding for Enter that checks if the cursor is at the end of a list item.
