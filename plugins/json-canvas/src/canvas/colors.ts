/**
 * The six JSON Canvas preset colors, mapped onto bb's theme tokens so they track light/dark and
 * custom palettes. Fallbacks are Obsidian's hues for themes that lack a token.
 *   1 red → --destructive, 2 orange → --warning, 3 yellow → --attention,
 *   4 green → --success, 5 blue → --timeline-accent (bb's cool accent), 6 purple → --pr-merged.
 */
export const ACCENT_COLORS: Record<string, { name: string; css: string }> = {
  "1": { name: "Red", css: "var(--destructive, #e93147)" },
  "2": { name: "Orange", css: "var(--warning, #e98d31)" },
  "3": { name: "Yellow", css: "var(--attention, #e9d731)" },
  "4": { name: "Green", css: "var(--success, #49bf47)" },
  "5": { name: "Blue", css: "var(--timeline-accent, #49b7f1)" },
  "6": { name: "Purple", css: "var(--pr-merged, #9549f1)" },
}

/** CSS color for a canvas color value (preset "1"–"6" or "#rrggbb"). */
export function colorCss(color: string | undefined): string | undefined {
  if (!color) return undefined
  const preset = ACCENT_COLORS[color]
  if (preset) return preset.css
  if (/^#[0-9a-f]{6}$/i.test(color) || /^#[0-9a-f]{3}$/i.test(color)) return color
  return undefined
}

export function resolveColor(
  color: string | undefined,
  isGroup: boolean,
): { border: string; bg: string; fg: string } | undefined {
  const c = colorCss(color)
  if (!c) return undefined
  return {
    fg: c,
    border: `color-mix(in oklab, ${c} 75%, transparent)`,
    bg: isGroup
      ? `color-mix(in oklab, ${c} 7%, transparent)`
      : `color-mix(in oklab, ${c} 9%, var(--card))`,
  }
}
