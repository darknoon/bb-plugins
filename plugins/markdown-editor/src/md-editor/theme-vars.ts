import { EditorView } from "@codemirror/view"

/**
 * Colours and fonts, as CSS custom-property chains:
 *   --md-editor-*  (host override)  →  bb theme variables  →  neutral fallback.
 * bb's plugin frames expose --foreground, --muted-foreground, --border, --muted,
 * --font-sans, --font-mono (apps/app/src/components/ui/theme.css), so inside bb the
 * editor follows the active palette and light/dark automatically.
 */
export const FG = "var(--md-editor-fg, var(--foreground, currentColor))"
export const MUTED =
  "var(--md-editor-muted, var(--muted-foreground, color-mix(in oklab, currentColor 62%, transparent)))"
export const BORDER = "var(--md-editor-border, var(--border, color-mix(in oklab, currentColor 16%, transparent)))"
/** Links read as underlined body text, like bb's own markdown. */
export const LINK = `var(--md-editor-link, ${FG})`
export const CODE_BG = "var(--md-editor-code-bg, var(--muted, color-mix(in oklab, currentColor 8%, transparent)))"
export const SELECTION =
  "var(--md-editor-selection, color-mix(in oklab, var(--timeline-accent, Highlight) 28%, transparent))"
export const FONT =
  "var(--md-editor-font, var(--font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif))"
export const MONO =
  "var(--md-editor-mono, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace))"

export type CodeToken = "comment" | "string" | "keyword" | "function" | "definition" | "constant" | "plain" | "tag"

const LIGHT: Record<CodeToken, string> = {
  comment: "#6a737d",
  string: "#032f62",
  keyword: "#d73a49",
  function: "#6f42c1",
  definition: "#e36209",
  constant: "#005cc5",
  plain: "#24292e",
  tag: "#22863a",
}
const DARK: Record<CodeToken, string> = {
  comment: "#8b949e",
  string: "#a5d6ff",
  keyword: "#ff7b72",
  function: "#d2a8ff",
  definition: "#ffa657",
  constant: "#79c0ff",
  plain: "#c9d1d9",
  tag: "#7ee787",
}

/** `--md-editor-code-<token>` wins (hosts map their code theme onto these); else palette default. */
export function codeColor(token: CodeToken): string {
  return `var(--md-editor-code-${token}, var(--md-c-${token}))`
}

function palette(colors: Record<CodeToken, string>) {
  return Object.fromEntries(Object.entries(colors).map(([k, v]) => [`--md-c-${k}`, v]))
}

/** Default code palettes, keyed on CodeMirror's dark-theme flag (EditorView.darkTheme). */
export const codePalette = EditorView.baseTheme({
  "&light": palette(LIGHT),
  "&dark": palette(DARK),
})

export const BG = "var(--md-editor-bg, var(--background, Canvas))"
/** Filled controls (checked task boxes). */
export const ACCENT = `var(--md-editor-accent, var(--primary, ${FG}))`
export const ACCENT_FG = "var(--md-editor-accent-fg, var(--primary-foreground, Canvas))"
export const CONTROL_BORDER = `var(--md-editor-control-border, var(--input, ${BORDER}))`
