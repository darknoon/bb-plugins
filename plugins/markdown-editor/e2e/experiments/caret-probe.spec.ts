import { test } from "@playwright/test"
import { join } from "node:path"

test("probe caretPositionFromPoint across hiding strategies", async ({ page }) => {
  const filePath = join(import.meta.dirname, "reduced-caret-test.html")
  await page.goto(`file://${filePath}`)
  await page.waitForTimeout(200)

  const output = await page.evaluate(() => {
    const lines = document.querySelectorAll(".line")
    const results: string[] = []

    for (const line of lines) {
      const label = (line as HTMLElement).dataset.label
      const rect = line.getBoundingClientRect()
      const y = rect.top + rect.height / 2

      const groups: { offset: number | null; fromX: number; toX: number; nodeText: string }[] = []
      let current: (typeof groups)[0] | null = null

      for (let x = rect.left; x < rect.right; x += 1) {
        let offset: number | null = null
        let nodeText = ""

        if ((document as any).caretPositionFromPoint) {
          const pos = (document as any).caretPositionFromPoint(x, y)
          if (pos) {
            offset = pos.offset
            nodeText = pos.offsetNode?.textContent?.slice(0, 30) ?? ""
          }
        } else if (document.caretRangeFromPoint) {
          const range = document.caretRangeFromPoint(x, y)
          if (range) {
            offset = range.startOffset
            nodeText = range.startContainer?.textContent?.slice(0, 30) ?? ""
          }
        }

        const relX = Math.round(x - rect.left)
        if (!current || current.offset !== offset || current.nodeText !== nodeText) {
          current = { offset, fromX: relX, toX: relX, nodeText }
          groups.push(current)
        } else {
          current.toX = relX
        }
      }

      results.push(`\n--- ${label} ---`)
      for (const g of groups) {
        const w = g.toX - g.fromX
        results.push(
          `  X=${String(g.fromX).padStart(3)}-${String(g.toX).padStart(3)} (${String(w).padStart(3)}px)  offset=${g.offset}  "${g.nodeText}"`,
        )
      }
    }

    return results.join("\n")
  })

  console.log(output)
})
