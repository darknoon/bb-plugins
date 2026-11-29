import type { CSSProperties } from "react"

interface TokenRule {
  scope?: string | readonly string[]
  settings: { foreground?: string }
}
interface CodeTheme {
  fg: string
  tokenColors: readonly TokenRule[]
}

const TOKENS: Record<string, string[]> = {
  comment: ["comment"],
  string: ["string"],
  keyword: ["keyword", "storage.type", "storage"],
  function: ["entity.name.function", "support.function"],
  definition: ["variable.other.constant", "variable.parameter", "variable"],
  constant: ["constant.numeric", "constant.language", "constant", "support.type", "entity.name.type"],
  tag: ["entity.name.tag"],
}

/** Foreground for a TextMate scope: the rule whose selector is the longest prefix match. */
function colorFor(theme: CodeTheme, scope: string): string | null {
  let best: { len: number; color: string } | null = null
  for (const rule of theme.tokenColors) {
    const color = rule.settings.foreground
    if (!color || rule.scope === undefined) continue
    const scopes = typeof rule.scope === "string" ? rule.scope.split(",") : rule.scope
    for (const raw of scopes) {
      const sel = raw.trim()
      if (sel.includes(" ")) continue // descendant selectors: skip
      if (scope === sel || scope.startsWith(sel + ".")) {
        if (!best || sel.length > best.len) best = { len: sel.length, color }
      }
    }
  }
  return best?.color ?? null
}

/** Map bb's active code theme onto the editor's --md-editor-code-* variables. */
export function codeThemeVars(theme: CodeTheme | null): CSSProperties {
  if (!theme) return {}
  const vars: Record<string, string> = { "--md-editor-code-plain": theme.fg }
  for (const [token, scopes] of Object.entries(TOKENS)) {
    for (const scope of scopes) {
      const color = colorFor(theme, scope)
      if (color) {
        vars[`--md-editor-code-${token}`] = color
        break
      }
    }
  }
  return vars as CSSProperties
}
