import { test } from "@playwright/test"

/**
 * Probe the actual DOM rects that CM6 sees for the nested bullet line
 * when the bullet decoration is active (cursor elsewhere).
 */
test("inspect DOM rects for nested bullet line", async ({ page }) => {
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
    // Find the cm-line div for the nested bullet
    const view = (window as any).__editorView
    const doc = view.state.doc.toString()
    const nestedIdx = doc.indexOf("Nested bullet")
    const line = view.state.doc.lineAt(nestedIdx)

    // Get the line's DOM element
    view.lineBlockAt(nestedIdx)
    const domAtPos = view.domAtPos(line.from)
    const lineDiv = domAtPos.node.nodeType === 1 ? domAtPos.node : domAtPos.node.parentElement
    const cmLine = lineDiv?.closest(".cm-line")

    if (!cmLine) return { error: "can't find cm-line" }

    const contentRect = view.contentDOM.getBoundingClientRect()
    const result: any[] = []

    // Walk all child nodes of the cm-line
    function walkNode(node: Node, depth: number) {
      if (node.nodeType === 3) {
        // Text node
        const text = node.textContent || ""
        const range = document.createRange()
        range.selectNodeContents(node)
        const rects = Array.from(range.getClientRects()).map(r => ({
          left: Math.round((r.left - contentRect.left) * 100) / 100,
          right: Math.round((r.right - contentRect.left) * 100) / 100,
          width: Math.round(r.width * 100) / 100,
        }))
        result.push({ type: "text", depth, text: JSON.stringify(text), rects })

        // Also check per-character rects
        const charRects: any[] = []
        for (let i = 0; i < text.length; i++) {
          range.setStart(node, i)
          range.setEnd(node, i + 1)
          const cr = range.getClientRects()[0]
          if (cr) {
            charRects.push({
              char: text[i],
              left: Math.round((cr.left - contentRect.left) * 100) / 100,
              width: Math.round(cr.width * 100) / 100,
            })
          }
        }
        result.push({ type: "char-rects", depth, charRects })
      } else if (node.nodeType === 1) {
        const el = node as Element
        const className = el.className || "(none)"
        const rects = Array.from(el.getClientRects()).map(r => ({
          left: Math.round((r.left - contentRect.left) * 100) / 100,
          right: Math.round((r.right - contentRect.left) * 100) / 100,
          width: Math.round(r.width * 100) / 100,
        }))
        result.push({
          type: "element",
          depth,
          tag: el.tagName,
          class: className,
          rects,
        })
        for (const child of el.childNodes) {
          walkNode(child, depth + 1)
        }
      }
    }

    for (const child of cmLine.childNodes) {
      walkNode(child, 0)
    }

    return result
  })

  console.log("\n=== DOM rects for nested bullet line (bullet decoration active) ===\n")
  for (const item of data) {
    const indent = "  ".repeat(item.depth || 0)
    if (item.type === "text") {
      console.log(`${indent}TEXT ${item.text}`)
      for (const r of item.rects) {
        console.log(`${indent}  rect: left=${r.left} right=${r.right} width=${r.width}`)
      }
    } else if (item.type === "char-rects") {
      for (const cr of item.charRects) {
        console.log(`${indent}  char ${JSON.stringify(cr.char)} left=${cr.left} width=${cr.width}`)
      }
    } else if (item.type === "element") {
      console.log(`${indent}ELEMENT <${item.tag} class="${item.class}">`)
      for (const r of item.rects) {
        console.log(`${indent}  rect: left=${r.left} right=${r.right} width=${r.width}`)
      }
    }
  }
})
