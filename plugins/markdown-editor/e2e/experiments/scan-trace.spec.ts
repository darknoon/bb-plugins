import { test } from "@playwright/test"

/**
 * Trace exactly what happens in CM6's scanTile for the nested bullet line.
 * Monkey-patch getClientRects on the relevant DOM nodes to log what CM6 sees.
 */
test("trace scanTile for nested bullet", async ({ page }) => {
  await page.goto("/")
  await page.waitForSelector(".cm-editor")

  // Place cursor on "Bullet one" so nested bullet has decoration
  await page.evaluate(() => {
    const view = (window as any).__editorView
    const doc = view.state.doc.toString()
    const idx = doc.indexOf("Bullet one")
    view.dispatch({ selection: { anchor: idx } })
    view.focus()
  })
  await page.waitForTimeout(200)

  const data = await page.evaluate(() => {
    const view = (window as any).__editorView
    const doc = view.state.doc.toString()
    const nestedIdx = doc.indexOf("Nested bullet")
    const line = view.state.doc.lineAt(nestedIdx)
    const contentRect = view.contentDOM.getBoundingClientRect()

    // What does posAtCoords return for various absolute X values?
    const midCoords = view.coordsAtPos(line.from, 1)
    const midY = midCoords ? (midCoords.top + midCoords.bottom) / 2 : 0

    const results: any = {
      contentRectLeft: contentRect.left,
      midY,
      lineFrom: line.from,
      lineTo: line.to,
    }

    // Get the actual line view from CM6's docView
    const lineView = view.docView.lineAt(line.from, 2) || view.docView.lineAt(line.from, -2)
    if (!lineView) {
      results.error = "Can't find lineView"
      return results
    }

    // Dump children info
    results.children = []
    let pos = line.from
    for (let i = 0; i < lineView.children.length; i++) {
      const child = lineView.children[i]
      const childLen = child.length
      const dom = child.dom
      const isText = child.isText ? child.isText() : false
      const isComposite = child.isComposite ? child.isComposite() : false

      let rects: any[] = []
      if (dom) {
        const domRects =
          dom.nodeType === 1
            ? (dom as Element).getClientRects()
            : (() => {
                const r = document.createRange()
                r.selectNodeContents(dom)
                return r.getClientRects()
              })()
        rects = Array.from(domRects).map(r => ({
          left: Math.round(r.left * 100) / 100,
          right: Math.round(r.right * 100) / 100,
          top: Math.round(r.top * 100) / 100,
          bottom: Math.round(r.bottom * 100) / 100,
          width: Math.round(r.width * 100) / 100,
        }))
      }

      results.children.push({
        index: i,
        posFrom: pos,
        posTo: pos + childLen,
        length: childLen,
        isText,
        isComposite,
        domType: dom?.nodeType,
        domTag: dom?.nodeType === 1 ? (dom as Element).tagName : "TEXT",
        className: dom?.nodeType === 1 ? (dom as Element).className : "",
        textContent: dom?.textContent?.slice(0, 30),
        flags: child.flags,
        rects,
      })
      pos += childLen
    }

    // Now call posAtCoords at goalColumn=122 and see what we get
    const goalAbsX = contentRect.left + 122
    const posResult = view.posAtCoords({ x: goalAbsX, y: midY })
    results.posAtCoords = {
      goalAbsX: Math.round(goalAbsX * 100) / 100,
      goalRelX: 122,
      y: Math.round(midY * 100) / 100,
      result: posResult,
      resultOffsetInLine: posResult != null ? posResult - line.from : null,
    }

    return results
  })

  console.log("\n=== scanTile trace ===\n")
  console.log("Content rect left:", data.contentRectLeft)
  console.log("Line:", data.lineFrom, "-", data.lineTo)
  console.log("\nChildren:")
  for (const c of data.children) {
    console.log(
      `  [${c.index}] pos=${c.posFrom}-${c.posTo} len=${c.length} ` +
        `${c.isText ? "TEXT" : c.isComposite ? "COMPOSITE" : "OTHER"} ` +
        `flags=${c.flags} ${c.domTag}${c.className ? "." + c.className.replace(/ /g, ".") : ""} ` +
        `"${c.textContent}"`,
    )
    for (const r of c.rects) {
      console.log(`    rect: abs(${r.left}-${r.right}) w=${r.width} top=${r.top} bot=${r.bottom}`)
    }
  }
  console.log("\nposAtCoords:", data.posAtCoords)
})
