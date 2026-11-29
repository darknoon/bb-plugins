import { test } from "@playwright/test"

/**
 * Test various CSS hiding techniques for inline marks.
 * For each technique, measure the span's getClientRects() to see if
 * CM6's binary search would work (needs non-zero height + sensible width).
 *
 * CM6's InlineCoordsScan.scan classifies rects by Y position:
 * - rect.bottom < targetY → "above"
 * - rect.top > targetY → "below" → narrows search LEFT (hi = mid)
 * - else → overlapping → measures X distance
 *
 * font-size:0 creates zero-height rects (top == bottom), which get
 * classified as "below" and break the binary search.
 */

const techniques = [
  {
    name: "font-size-0",
    label: "font-size: 0 (current, broken)",
    css: `font-size: 0; color: transparent;`,
    pseudoCss: `content: '•'; font-size: 16px; color: #888;`,
  },
  {
    name: "color-transparent-absolute",
    label: "color: transparent + absolute ::before",
    css: `color: transparent; position: relative;`,
    pseudoCss: `content: '•'; position: absolute; left: 0; color: #888; pointer-events: none;`,
  },
  {
    name: "visibility-hidden",
    label: "visibility: hidden",
    css: `visibility: hidden;`,
    pseudoCss: ``,
  },
  {
    name: "width-0-overflow",
    label: "display: inline-block; width: 0; overflow: hidden",
    css: `display: inline-block; width: 0; overflow: hidden;`,
    pseudoCss: ``,
  },
  {
    name: "color-transparent-only",
    label: "color: transparent (no pseudo)",
    css: `color: transparent;`,
    pseudoCss: ``,
  },
  {
    name: "text-indent-negative",
    label: "text-indent: -9999px (inline-block)",
    css: `display: inline-block; text-indent: -9999px; overflow: hidden; width: 0;`,
    pseudoCss: ``,
  },
  {
    name: "clip-path",
    label: "clip-path: inset(0 100% 0 0)",
    css: `clip-path: inset(0 100% 0 0);`,
    pseudoCss: ``,
  },
  {
    name: "scale-0",
    label: "transform: scaleX(0)",
    css: `display: inline-block; transform: scaleX(0); transform-origin: left;`,
    pseudoCss: ``,
  },
]

test("compare hiding techniques — rect dimensions", async ({ page }) => {
  // Build a test page with all techniques
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; font-size: 16px; line-height: 1.6; padding: 2em; }
  .line { margin: 0.25em 0; }
  ${techniques
    .map(
      t => `
    .mark-${t.name} { ${t.css} }
    ${t.pseudoCss ? `.mark-${t.name}::before { ${t.pseudoCss} }` : ""}
  `,
    )
    .join("\n")}
</style></head><body>
<div class="line" data-tech="normal">Normal:   <span>-</span> Some text after the dash</div>
${techniques
  .map(
    t => `
<div class="line" data-tech="${t.name}">${t.label}:   <span class="mark-${t.name}">-</span> Some text after the dash</div>
`,
  )
  .join("\n")}
</body></html>`

  await page.setContent(html)
  await page.waitForTimeout(100)

  const results = await page.evaluate(
    (techNames: string[]) => {
      const allTechs = ["normal", ...techNames]
      const data: Record<string, any> = {}

      for (const tech of allTechs) {
        const line = document.querySelector(`[data-tech="${tech}"]`) as HTMLElement
        if (!line) continue

        const span = line.querySelector("span") as HTMLElement
        const spanRects = Array.from(span.getClientRects()).map(r => ({
          width: Math.round(r.width * 100) / 100,
          height: Math.round(r.height * 100) / 100,
          top: Math.round(r.top * 100) / 100,
          bottom: Math.round(r.bottom * 100) / 100,
        }))

        // Also get the text node inside the span
        const textNode = span.firstChild
        let textRects: any[] = []
        if (textNode && textNode.nodeType === 3) {
          const range = document.createRange()
          range.selectNodeContents(textNode)
          textRects = Array.from(range.getClientRects()).map(r => ({
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
            top: Math.round(r.top * 100) / 100,
            bottom: Math.round(r.bottom * 100) / 100,
          }))
        }

        // Check if caretPositionFromPoint works through this span
        const lineRect = line.getBoundingClientRect()
        const y = lineRect.top + lineRect.height / 2

        // Find X position well past the span (where "Some text" is)
        const afterSpan = span.nextSibling
        let textStartX = 0
        if (afterSpan && afterSpan.nodeType === 3) {
          const r = document.createRange()
          r.setStart(afterSpan, 5) // "Some " -> "t"
          r.setEnd(afterSpan, 6)
          const cr = r.getClientRects()[0]
          if (cr) textStartX = cr.left
        }

        // Test caretRangeFromPoint at a position past the span
        let caretTest = null
        if (textStartX) {
          const range = document.caretRangeFromPoint?.(textStartX, y)
          if (range) {
            caretTest = {
              x: Math.round(textStartX),
              offset: range.startOffset,
              nodeText: range.startContainer.textContent?.slice(0, 20),
            }
          }
        }

        data[tech] = {
          spanRect: spanRects[0] || null,
          textNodeRect: textRects[0] || null,
          zeroHeight: spanRects[0] ? spanRects[0].top === spanRects[0].bottom : null,
          zeroWidth: spanRects[0] ? spanRects[0].width === 0 : null,
          caretTest,
        }
      }
      return data
    },
    techniques.map(t => t.name),
  )

  console.log("\n=== Hiding Technique Comparison ===\n")
  console.log("Key: CM6 needs non-zero HEIGHT (otherwise binary search breaks)")
  console.log("     Zero WIDTH is desired for marks like ** but not for bullet replacement\n")

  const header =
    "Technique".padEnd(45) +
    "Span W".padStart(8) +
    "Span H".padStart(8) +
    "  0-H?".padStart(7) +
    "  0-W?".padStart(7) +
    "  Text W".padStart(8) +
    "  Text H".padStart(8)
  console.log(header)
  console.log("-".repeat(header.length))

  const allKeys = ["normal", ...techniques.map(t => t.name)]
  const labels: Record<string, string> = { normal: "Normal (baseline)" }
  for (const t of techniques) labels[t.name] = t.label

  for (const key of allKeys) {
    const d = results[key]
    if (!d) continue
    const spanW = d.spanRect ? String(d.spanRect.width) : "n/a"
    const spanH = d.spanRect ? String(d.spanRect.height) : "n/a"
    const textW = d.textNodeRect ? String(d.textNodeRect.width) : "n/a"
    const textH = d.textNodeRect ? String(d.textNodeRect.height) : "n/a"
    const zH = d.zeroHeight === true ? "YES ✗" : d.zeroHeight === false ? "no  ✓" : "n/a"
    const zW = d.zeroWidth === true ? "YES" : d.zeroWidth === false ? "no" : "n/a"

    console.log(
      (labels[key] || key).padEnd(45) +
        spanW.padStart(8) +
        spanH.padStart(8) +
        zH.padStart(7) +
        zW.padStart(7) +
        textW.padStart(8) +
        textH.padStart(8),
    )
  }

  console.log("\nCaretRangeFromPoint test (clicking past the span):")
  for (const key of allKeys) {
    const d = results[key]
    if (!d?.caretTest) continue
    console.log(
      `  ${(labels[key] || key).padEnd(45)} offset=${d.caretTest.offset} in "${d.caretTest.nodeText}"`,
    )
  }
})
