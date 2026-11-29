import { test } from "@playwright/test"

/**
 * Probe CM6 coordinate resolution for lines that already use Decoration.replace
 * (checkboxes) and lines with Decoration.mark (bullets, inline marks).
 *
 * Uses the existing dev page which has all these elements.
 */
test("posAtCoords for checkbox line (Decoration.replace)", async ({ page }) => {
  await page.goto("/")
  await page.waitForSelector(".cm-editor")

  // Put cursor on line 1 so all decorations are active on other lines
  await page.evaluate(() => {
    const view = (window as any).__editorView
    view.dispatch({ selection: { anchor: 0 } })
    view.focus()
  })
  await page.waitForTimeout(200)

  const data = await page.evaluate(() => {
    const view = (window as any).__editorView
    const contentRect = view.contentDOM.getBoundingClientRect()
    const doc = view.state.doc

    function probeLine(text: string) {
      const idx = doc.toString().indexOf(text)
      if (idx === -1) return { error: `"${text}" not found` }
      const line = doc.lineAt(idx)
      const midCoords = view.coordsAtPos(line.from, 1)
      const midY = midCoords ? (midCoords.top + midCoords.bottom) / 2 : 0

      // coordsAtPos
      const posCoords: any[] = []
      for (let i = line.from; i <= line.to; i++) {
        const c = view.coordsAtPos(i, 1)
        const ch = i < line.to ? doc.sliceString(i, i + 1) : "EOL"
        posCoords.push({
          offset: i - line.from,
          char: ch,
          x: c ? Math.round((c.left - contentRect.left) * 100) / 100 : null,
        })
      }

      // posAtCoords reverse
      const reverseProbe: any[] = []
      for (let goalX = 0; goalX <= 200; goalX += 10) {
        const absX = contentRect.left + goalX
        const pos = view.posAtCoords({ x: absX, y: midY })
        if (pos != null) {
          const off = pos - line.from
          const ch = pos < line.to ? doc.sliceString(pos, pos + 1) : "EOL"
          reverseProbe.push({ goalX, resolvedOffset: off, resolvedChar: ch })
        }
      }

      // lineView children
      const lineView = view.docView.lineAt(line.from, 2) || view.docView.lineAt(line.from, -2)
      const children: any[] = []
      if (lineView) {
        let p = line.from
        for (let i = 0; i < lineView.children.length; i++) {
          const child = lineView.children[i]
          const dom = child.dom
          let rects: any[] = []
          if (dom) {
            const rs =
              dom.nodeType === 1
                ? (dom as Element).getClientRects()
                : (() => {
                    const r = document.createRange()
                    r.selectNodeContents(dom)
                    return r.getClientRects()
                  })()
            rects = Array.from(rs).map((r: DOMRect) => ({
              left: Math.round((r.left - contentRect.left) * 100) / 100,
              right: Math.round((r.right - contentRect.left) * 100) / 100,
              width: Math.round(r.width * 100) / 100,
              height: Math.round((r.bottom - r.top) * 100) / 100,
            }))
          }
          children.push({
            index: i,
            length: child.length,
            flags: child.flags,
            text: dom?.textContent?.slice(0, 20),
            rects,
          })
          p += child.length
        }
      }

      return { lineText: line.text, posCoords, reverseProbe, children }
    }

    return {
      taskLine: probeLine("Task item"),
      completedTaskLine: probeLine("Completed task"),
      bulletLine: probeLine("Nested bullet"),
      boldLine: probeLine("bold"),
    }
  })

  function printProbe(label: string, probe: any) {
    console.log(`\n--- ${label} ---`)
    console.log(`Line: ${JSON.stringify(probe.lineText)}`)
    console.log("Children:")
    for (const c of probe.children) {
      const flagStr = c.flags & 48 ? "WIDGET" : c.flags ? `flags=${c.flags}` : "TEXT"
      console.log(`  [${c.index}] len=${c.length} ${flagStr} "${c.text}"`)
      for (const r of c.rects) {
        console.log(`    rect: left=${r.left} right=${r.right} w=${r.width} h=${r.height}`)
      }
    }
    console.log("coordsAtPos:")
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
  }

  printProbe("TASK LINE (uses Decoration.replace for checkbox)", data.taskLine)
  printProbe("COMPLETED TASK (uses Decoration.replace)", data.completedTaskLine)
  printProbe("BULLET LINE (uses Decoration.mark + font-size:0)", data.bulletLine)
  printProbe("BOLD LINE (uses Decoration.mark + font-size:0 on **)", data.boldLine)
})
