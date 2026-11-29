# Styling

How markdown syntax tree nodes are visually rendered.

## Approach

We use CM6's `HighlightStyle.define` with the `class` option to map syntax tree tags to our own `.cm-md-*` CSS classes. CM6 handles the viewport-scoped tree walking — we just define the tag → class mapping. This gives us full control over class names and theming without writing a manual tree walker.

For cases the tag system can't express (e.g. block-level backgrounds spanning full code fences), we add a targeted `ViewPlugin` — but only where needed.

Classes are styled via CSS custom properties with fallbacks matching Dave's theme.

## Custom properties

The editor consumes these from the host environment:

| Variable                   | Light fallback         | Dark fallback          | Used for               |
| -------------------------- | ---------------------- | ---------------------- | ---------------------- |
| `--color-foreground`       | `oklch(0.145 0 0)`     | `oklch(0.985 0 0)`     | Body text              |
| `--color-muted-foreground` | `oklch(0.556 0 0)`     | `oklch(0.708 0 0)`     | Markers, metadata      |
| `--color-link`             | `oklch(0.55 0.18 240)` | `oklch(0.65 0.16 240)` | Links, headings        |
| `--color-border`           | `oklch(0.922 0 0)`     | `oklch(0.269 0 0)`     | Blockquote borders, hr |

The dev page sets these as defaults. When hosted in Dave, Dave's theme provides them automatically.

## Element styles

### Headings

Headings are styled on the entire line (the `ATXHeading1`–`ATXHeading6` nodes).

| Level | Font size | Weight |
| ----- | --------- | ------ |
| H1    | 1.5em     | 700    |
| H2    | 1.3em     | 700    |
| H3    | 1.15em    | 700    |
| H4    | 1.05em    | 600    |
| H5    | 1em       | 600    |
| H6    | 1em       | 600    |

Color: `var(--color-foreground)`. The `#` markers (when visible) use `var(--color-muted-foreground)`.

### Strong (bold)

`font-weight: 700`. Markers (`**`) use `var(--color-muted-foreground)`.

### Emphasis (italic)

`font-style: italic`. Markers (`*`, `_`) use `var(--color-muted-foreground)`.

### Strikethrough

`text-decoration: line-through`. Markers (`~~`) use `var(--color-muted-foreground)`.

### Inline code

`font-family: ui-monospace, SFMono-Regular, Menlo, monospace`. `font-size: 0.85em`. Subtle background: `color-mix(in oklch, var(--color-muted-foreground) 12%, transparent)`. Backtick markers use `var(--color-muted-foreground)`.

### Links

Link text: `color: var(--color-link)`, `text-decoration: underline`, underline color at 40% opacity. URL portion: `var(--color-muted-foreground)`, `font-size: 0.9em`. Brackets/parens: `var(--color-muted-foreground)`.

### Blockquotes

Content lines: `color: var(--color-muted-foreground)`. `>` marker: `var(--color-muted-foreground)`. Left border (future, when hide/reveal lands): `2px solid var(--color-border)`.

### Code blocks

Fenced code background: `color-mix(in oklch, var(--color-muted-foreground) 8%, transparent)`. Border-radius: `0.5rem`. Fence markers (` ``` `) and language tag: `var(--color-muted-foreground)`.

### Horizontal rule

`---` line: `border-bottom: 1px solid var(--color-border)`.

### Task checkboxes

`[ ]` and `[x]` styled as markers in `var(--color-muted-foreground)`. Checked items: `text-decoration: line-through`, muted text color.

## Implementation

Primary styling via `HighlightStyle.define` with `class` mappings:

```ts
HighlightStyle.define([
  { tag: tags.heading1, class: "cm-md-heading1" },
  { tag: tags.strong, class: "cm-md-strong" },
  { tag: tags.emphasis, class: "cm-md-emphasis" },
  { tag: tags.strikethrough, class: "cm-md-strikethrough" },
  { tag: tags.monospace, class: "cm-md-code" },
  { tag: tags.link, class: "cm-md-link" },
  { tag: tags.url, class: "cm-md-url" },
  { tag: tags.quote, class: "cm-md-quote" },
  { tag: tags.processingInstruction, class: "cm-md-marker" },
  // ... etc
])
```

Marker nodes (`EmphasisMark`, `HeaderMark`, `CodeMark`, etc.) map to `tags.processingInstruction` in lezer-markdown, so they all get `.cm-md-marker` — letting the hide/reveal engine target them independently.

A `ViewPlugin` is added only for block-level decorations that tags can't express (code fence backgrounds, blockquote borders spanning multiple lines).
