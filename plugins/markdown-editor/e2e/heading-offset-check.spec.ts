import { test, expect } from "@playwright/test"

test("heading text is flush left when cursor is away", async ({ page }) => {
  await page.goto("/")
  await page.waitForFunction(() => (window as any).__editorView != null)

  // Click away from the heading (e.g. end of doc) to ensure cursor is not on heading line
  await page.evaluate(() => {
    const view = (window as any).__editorView
    const end = view.state.doc.length
    view.dispatch({ selection: { anchor: end } })
  })
  await page.waitForTimeout(200)

  // Measure: heading line left edge vs heading text left edge
  const result = await page.evaluate(() => {
    const view = (window as any).__editorView
    // Line 1 is "# Heading 1"
    const line = view.state.doc.line(1)
    view.lineBlockAt(line.from)

    // Get the DOM line element
    const lineDOM = view.domAtPos(line.from).node
    const lineEl = lineDOM.nodeType === 1 ? lineDOM : lineDOM.parentElement
    const cmLine = lineEl?.closest(".cm-line")
    if (!cmLine) return { error: "no cm-line found" }

    const lineRect = cmLine.getBoundingClientRect()

    // Find the first visible text node
    const walker = document.createTreeWalker(cmLine, NodeFilter.SHOW_TEXT, {
      acceptNode: node => {
        const parent = node.parentElement
        if (!parent) return NodeFilter.FILTER_REJECT
        const style = getComputedStyle(parent)
        if (style.fontSize === "0px" || style.display === "none") return NodeFilter.FILTER_REJECT
        if (node.textContent?.trim()) return NodeFilter.FILTER_ACCEPT
        return NodeFilter.FILTER_REJECT
      },
    })
    const firstText = walker.nextNode()
    if (!firstText) return { error: "no visible text found" }

    const range = document.createRange()
    range.selectNodeContents(firstText)
    const textRect = range.getBoundingClientRect()

    return {
      lineLeft: lineRect.left,
      textLeft: textRect.left,
      offset: textRect.left - lineRect.left,
      text: firstText.textContent?.substring(0, 20),
    }
  })

  // Also measure a regular paragraph line for comparison
  const paraResult = await page.evaluate(() => {
    const view = (window as any).__editorView
    // Find the "Some regular text" line
    for (let i = 1; i <= view.state.doc.lines; i++) {
      const line = view.state.doc.line(i)
      if (line.text.startsWith("Some regular")) {
        const lineDOM = view.domAtPos(line.from).node
        const lineEl = lineDOM.nodeType === 1 ? lineDOM : lineDOM.parentElement
        const cmLine = lineEl?.closest(".cm-line")
        if (!cmLine) return { error: "no cm-line" }
        const lineRect = cmLine.getBoundingClientRect()
        const walker = document.createTreeWalker(cmLine, NodeFilter.SHOW_TEXT, {
          acceptNode: (node: Text) => {
            const parent = node.parentElement
            if (!parent) return NodeFilter.FILTER_REJECT
            const style = getComputedStyle(parent)
            if (style.fontSize === "0px" || style.display === "none")
              return NodeFilter.FILTER_REJECT
            if (node.textContent?.trim()) return NodeFilter.FILTER_ACCEPT
            return NodeFilter.FILTER_REJECT
          },
        })
        const firstText = walker.nextNode()
        if (!firstText) return { error: "no text" }
        const range = document.createRange()
        range.selectNodeContents(firstText)
        const textRect = range.getBoundingClientRect()
        return {
          lineLeft: lineRect.left,
          textLeft: textRect.left,
          offset: textRect.left - lineRect.left,
        }
      }
    }
    return { error: "line not found" }
  })

  console.log("Heading offset:", JSON.stringify(result, null, 2))
  console.log("Paragraph offset:", JSON.stringify(paraResult, null, 2))

  // Heading text should be at the same horizontal position as paragraph text
  expect(Math.abs(result.offset - paraResult.offset)).toBeLessThan(2)
})
