import { test } from "@playwright/test"

test("probe heading syntax tree nodes and visual offset", async ({ page }) => {
  await page.goto("/")
  await page.waitForFunction(() => (window as any).__editorView != null)

  // 1. Dump all syntax tree nodes on heading lines
  const syntaxDump = await page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No editor view")

    const doc = view.state.doc
    const line1 = doc.line(1) // "# Heading 1"
    const results: string[] = []

    results.push(`Line 1 text: "${line1.text}"`)
    results.push(`Line 1 range: from=${line1.from}, to=${line1.to}`)
    results.push("")

    // Access syntax tree via the facet system
    // @codemirror/language stores it in a state field
    // We can iterate the tree by finding it in the state fields
    const stateFields = Object.keys(view.state)
    results.push(`State keys: ${stateFields.join(", ")}`)

    // Try the Language.state approach — iterate through state.values to find the tree
    let tree: any = null
    for (const val of (view.state as any).values ?? []) {
      if (val && typeof val === "object" && val.context?.tree) {
        tree = val.context.tree
        break
      }
    }

    if (!tree) {
      // Fallback: try finding tree via field access patterns
      for (const val of (view.state as any).values ?? []) {
        if (val && typeof val === "object" && typeof val.iterate === "function") {
          tree = val
          break
        }
      }
    }

    if (!tree) {
      results.push("Could not find syntax tree in state values")
      // Dump state value types for debugging
      const vals = (view.state as any).values ?? []
      for (let i = 0; i < vals.length; i++) {
        const v = vals[i]
        if (v && typeof v === "object") {
          results.push(
            `  values[${i}]: ${v.constructor?.name ?? typeof v} keys=${Object.keys(v).slice(0, 5).join(",")}`,
          )
        }
      }
      return results.join("\n")
    }

    results.push("--- Syntax tree nodes on line 1 ---")
    tree.iterate({
      from: line1.from,
      to: line1.to,
      enter(node: any) {
        const text = doc.sliceString(node.from, node.to)
        const isMark = node.name.endsWith("Mark")
        results.push(
          `  ${node.name}  from=${node.from} to=${node.to}  isMark=${isMark}  text="${text}"`,
        )
      },
    })

    // Also check line 3 for "## Heading 2"
    const line3 = doc.line(3) // "## Heading 2"
    results.push("")
    results.push(`Line 3 text: "${line3.text}"`)
    results.push("--- Syntax tree nodes on line 3 ---")
    tree.iterate({
      from: line3.from,
      to: line3.to,
      enter(node: any) {
        const text = doc.sliceString(node.from, node.to)
        const isMark = node.name.endsWith("Mark")
        results.push(
          `  ${node.name}  from=${node.from} to=${node.to}  isMark=${isMark}  text="${text}"`,
        )
      },
    })

    return results.join("\n")
  })

  console.log("\n=== SYNTAX TREE DUMP ===")
  console.log(syntaxDump)

  // 2. Check isInlineMark matching for heading-related node names
  const markCheck = await page.evaluate(() => {
    const headingNodeNames = [
      "ATXHeading1",
      "ATXHeading2",
      "ATXHeading3",
      "HeaderMark",
      "HeadingMark",
      "SetextHeading1",
      "SetextHeading2",
      // Names we might find in the tree
      "Heading",
      "HeadingMark1",
      "HeadingMark2",
    ]

    const neverHide = new Set(["HashtagMark"])
    const hiddenContentNodes = new Set(["URL"])

    function isInlineMark(name: string): boolean {
      if (hiddenContentNodes.has(name)) return true
      if (!name.endsWith("Mark")) return false
      return !neverHide.has(name)
    }

    return headingNodeNames.map(name => `  ${name}: isInlineMark=${isInlineMark(name)}`).join("\n")
  })

  console.log("\n=== isInlineMark CHECK ===")
  console.log(markCheck)

  // 3. Move cursor away from heading line, then measure DOM structure + visual offset
  // First click somewhere far from line 1 (e.g. line 10)
  await page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No editor view")

    // Move cursor to end of document (away from heading)
    const docLen = view.state.doc.length
    view.dispatch({ selection: { anchor: docLen } })

    // Force a synchronize
    view.requestMeasure()

    return "cursor moved"
  })

  // Wait for decorations to update
  await page.waitForTimeout(100)

  // Now dump the DOM structure of line 1
  const lineDom = await page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No editor view")

    const doc = view.state.doc
    const line1 = doc.line(1)

    // Get the DOM element for line 1
    view.lineBlockAt(line1.from)
    const domAtPos = view.domAtPos(line1.from)
    const lineEl = domAtPos.node.parentElement?.closest(".cm-line") ?? domAtPos.node.parentElement

    if (!lineEl) return "Could not find line element"

    const results: string[] = []
    results.push(`Line element tag: ${lineEl.tagName}, class: ${lineEl.className}`)

    // Walk all child nodes
    function dumpNode(node: Node, indent: string) {
      if (node.nodeType === Node.TEXT_NODE) {
        results.push(`${indent}TEXT: "${node.textContent}"`)
        return
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as HTMLElement
        const rect = el.getBoundingClientRect()
        const styles = getComputedStyle(el)
        results.push(
          `${indent}<${el.tagName.toLowerCase()} class="${el.className}" ` +
            `style:fontSize="${styles.fontSize}" style:display="${styles.display}" ` +
            `rect=[${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}]>`,
        )
        for (const child of el.childNodes) {
          dumpNode(child, indent + "  ")
        }
      }
    }

    dumpNode(lineEl, "")

    // Also measure the line rect vs content rect
    const lineRect = lineEl.getBoundingClientRect()
    results.push("")
    results.push(
      `Line bounding rect: left=${Math.round(lineRect.left)} top=${Math.round(lineRect.top)} w=${Math.round(lineRect.width)} h=${Math.round(lineRect.height)}`,
    )

    // Find the visible text content and measure its position
    const textSpans = lineEl.querySelectorAll("span, [class]")
    for (const span of textSpans) {
      const s = span as HTMLElement
      const r = s.getBoundingClientRect()
      if (r.width > 0) {
        results.push(
          `  visible span: class="${s.className}" text="${s.textContent}" ` +
            `left=${Math.round(r.left)} width=${Math.round(r.width)}`,
        )
      }
    }

    return results.join("\n")
  })

  console.log("\n=== LINE 1 DOM (cursor away) ===")
  console.log(lineDom)

  // 4. Now move cursor TO the heading line and compare
  await page.evaluate(() => {
    const view = (window as any).__editorView
    view.dispatch({ selection: { anchor: 0 } }) // cursor at start of line 1
    view.requestMeasure()
  })
  await page.waitForTimeout(100)

  const lineDomTouched = await page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No editor view")

    const doc = view.state.doc
    const line1 = doc.line(1)
    const domAtPos = view.domAtPos(line1.from)
    const lineEl = domAtPos.node.parentElement?.closest(".cm-line") ?? domAtPos.node.parentElement

    if (!lineEl) return "Could not find line element"

    const results: string[] = []
    results.push(`Line element tag: ${lineEl.tagName}, class: ${lineEl.className}`)

    function dumpNode(node: Node, indent: string) {
      if (node.nodeType === Node.TEXT_NODE) {
        results.push(`${indent}TEXT: "${node.textContent}"`)
        return
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as HTMLElement
        const rect = el.getBoundingClientRect()
        const styles = getComputedStyle(el)
        results.push(
          `${indent}<${el.tagName.toLowerCase()} class="${el.className}" ` +
            `style:fontSize="${styles.fontSize}" style:display="${styles.display}" ` +
            `rect=[${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}]>`,
        )
        for (const child of el.childNodes) {
          dumpNode(child, indent + "  ")
        }
      }
    }

    dumpNode(lineEl, "")

    const lineRect = lineEl.getBoundingClientRect()
    results.push("")
    results.push(
      `Line bounding rect: left=${Math.round(lineRect.left)} top=${Math.round(lineRect.top)} w=${Math.round(lineRect.width)} h=${Math.round(lineRect.height)}`,
    )

    return results.join("\n")
  })

  console.log("\n=== LINE 1 DOM (cursor ON line) ===")
  console.log(lineDomTouched)

  // 5. Measure visual offset comparison
  const offsetComparison = await page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No editor view")
    const doc = view.state.doc
    const line1 = doc.line(1)

    // Measure with cursor ON line (current state)
    const domAtPos = view.domAtPos(line1.from)
    const lineEl = domAtPos.node.parentElement?.closest(".cm-line") ?? domAtPos.node.parentElement
    if (!lineEl) return "no line el"

    const lineRect = (lineEl as HTMLElement).getBoundingClientRect()

    // Find first visible text
    const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT)
    let firstTextRect: DOMRect | null = null
    while (walker.nextNode()) {
      const range = document.createRange()
      range.selectNodeContents(walker.currentNode)
      const r = range.getBoundingClientRect()
      if (r.width > 0) {
        firstTextRect = r
        break
      }
    }

    const cursorOnOffset = firstTextRect ? Math.round(firstTextRect.left - lineRect.left) : null

    // Now move cursor away
    view.dispatch({ selection: { anchor: doc.length } })
    view.requestMeasure()

    // Need to wait — return a promise-like approach won't work, so just measure immediately
    // (decorations update synchronously in CM6 on dispatch)

    const domAtPos2 = view.domAtPos(line1.from)
    const lineEl2 =
      domAtPos2.node.parentElement?.closest(".cm-line") ?? domAtPos2.node.parentElement
    if (!lineEl2) return "no line el 2"

    const lineRect2 = (lineEl2 as HTMLElement).getBoundingClientRect()
    const walker2 = document.createTreeWalker(lineEl2, NodeFilter.SHOW_TEXT)
    let firstTextRect2: DOMRect | null = null
    while (walker2.nextNode()) {
      const range = document.createRange()
      range.selectNodeContents(walker2.currentNode)
      const r = range.getBoundingClientRect()
      if (r.width > 0) {
        firstTextRect2 = r
        break
      }
    }

    const cursorAwayOffset = firstTextRect2
      ? Math.round(firstTextRect2.left - lineRect2.left)
      : null

    return [
      `Cursor ON line:  first visible text offset from line left = ${cursorOnOffset}px`,
      `  first text: "${firstTextRect ? "found" : "none"}"`,
      `Cursor AWAY:     first visible text offset from line left = ${cursorAwayOffset}px`,
      `  first text: "${firstTextRect2 ? "found" : "none"}"`,
      `Delta: ${cursorOnOffset != null && cursorAwayOffset != null ? cursorAwayOffset - cursorOnOffset : "N/A"}px`,
    ].join("\n")
  })

  console.log("\n=== VISUAL OFFSET COMPARISON ===")
  console.log(offsetComparison)
})
