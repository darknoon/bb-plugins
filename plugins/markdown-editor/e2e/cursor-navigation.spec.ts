import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

/**
 * Regression test for cursor X-position jumping when arrowing up/down
 * through lines with hide/reveal decorations (bullets, checkboxes).
 */

/** Helper: get the cursor's bounding rect from CM6 */
async function getCursorRect(page: Page) {
  return page.evaluate(() => {
    const cursor = document.querySelector(".cm-cursor, .cm-cursor-primary")
    if (!cursor) throw new Error("No CM6 cursor found")
    const rect = cursor.getBoundingClientRect()
    return { x: rect.x, y: rect.y }
  })
}

/** Helper: get CM6 selection offset + goalColumn */
async function getSelectionInfo(page: Page) {
  return page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    const sel = view.state.selection.main
    const line = view.state.doc.lineAt(sel.head)
    return {
      head: sel.head,
      lineNumber: line.number,
      lineContent: line.text,
      offsetInLine: sel.head - line.from,
      goalColumn: sel.goalColumn,
    }
  })
}

/** Helper: set CM6 selection to a character offset */
async function setCursorPos(page: Page, offset: number) {
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found — is dev/main.ts exposing it?")
    view.dispatch({ selection: { anchor: pos } })
    view.focus()
  }, offset)
}

/** Helper: find the character offset of a string in the document */
async function findTextOffset(page: Page, text: string) {
  return page.evaluate(t => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found — is dev/main.ts exposing it?")
    const doc = view.state.doc.toString()
    const idx = doc.indexOf(t)
    if (idx === -1) throw new Error(`Text "${t}" not found in document`)
    return idx
  }, text)
}

/**
 * Probe what CM6 thinks the coordinates are for every position on a line,
 * and what posAtCoords returns for various X values.
 */
async function probeLineCoords(page: Page, lineNumber: number) {
  return page.evaluate(ln => {
    const view = (window as any).__editorView
    const line = view.state.doc.line(ln)
    const contentRect = view.contentDOM.getBoundingClientRect()

    // coordsAtPos for every offset on the line
    const posCoords: { offset: number; char: string; x: number | null }[] = []
    for (let i = line.from; i <= line.to; i++) {
      const coords = view.coordsAtPos(i, 1)
      const ch = i < line.to ? view.state.doc.sliceString(i, i + 1) : "EOL"
      posCoords.push({
        offset: i - line.from,
        char: ch,
        x: coords ? Math.round((coords.left - contentRect.left) * 100) / 100 : null,
      })
    }

    // posAtCoords reverse lookup
    const midY = (() => {
      const coords = view.coordsAtPos(line.from, 1)
      return coords ? (coords.top + coords.bottom) / 2 : 0
    })()

    const reverseProbe: { goalX: number; resolvedOffset: number; resolvedChar: string }[] = []
    for (let goalX = 0; goalX <= 200; goalX += 5) {
      const absX = contentRect.left + goalX
      const pos = view.posAtCoords({ x: absX, y: midY })
      if (pos != null) {
        const off = pos - line.from
        const ch = pos < line.to ? view.state.doc.sliceString(pos, pos + 1) : "EOL"
        reverseProbe.push({ goalX, resolvedOffset: off, resolvedChar: ch })
      }
    }

    return { lineText: line.text, posCoords, reverseProbe }
  }, lineNumber)
}

test.describe("cursor vertical navigation with hide/reveal", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("down-arrow preserves X position through bullet lines", async ({ page }) => {
    const offset = await findTextOffset(page, "Nested bullet")
    await setCursorPos(page, offset + "Nested bullet".length)
    await page.waitForTimeout(100)

    const startSel = await getSelectionInfo(page)
    const startRect = await getCursorRect(page)
    console.log("START:", { ...startRect, ...startSel })

    // Arrow up — now cursor is on "Bullet two", nested line has bullet decoration
    await page.keyboard.press("ArrowUp")
    await page.waitForTimeout(100)
    const upSel = await getSelectionInfo(page)
    const upRect = await getCursorRect(page)
    console.log("AFTER UP:", { ...upRect, ...upSel })

    // Probe the nested bullet line while cursor is on "Bullet two"
    // This is what CM6 sees when it's about to compute ArrowDown
    console.log("\n=== NESTED LINE coords (while cursor is on Bullet two) ===")
    const probe = await probeLineCoords(page, startSel.lineNumber)
    console.log("Line:", JSON.stringify(probe.lineText))
    console.log("coordsAtPos (forward):")
    for (const p of probe.posCoords) {
      console.log(
        `  [${String(p.offset).padStart(2)}] ${JSON.stringify(p.char).padEnd(5)} x=${p.x}`,
      )
    }
    console.log("posAtCoords reverse:")
    for (const r of probe.reverseProbe) {
      console.log(
        `  goalX=${String(r.goalX).padStart(3)} -> offset ${String(r.resolvedOffset).padStart(2)} ${JSON.stringify(r.resolvedChar)}`,
      )
    }

    // Arrow down
    await page.keyboard.press("ArrowDown")
    await page.waitForTimeout(100)
    const downSel = await getSelectionInfo(page)
    const downRect = await getCursorRect(page)
    console.log("\nAFTER DOWN:", { ...downRect, ...downSel })
    console.log(`X delta: ${downRect.x - startRect.x}px`)

    expect(Math.abs(downRect.x - startRect.x)).toBeLessThan(5)
  })
})
