import { test } from "@playwright/test"
import type { Page } from "@playwright/test"

/** Set CM6 cursor position */
async function setCursorPos(page: Page, offset: number) {
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    view.dispatch({ selection: { anchor: pos } })
    view.focus()
  }, offset)
}

/** Find the character offset of a string in the document */
async function findTextOffset(page: Page, text: string) {
  return page.evaluate(t => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    const idx = view.state.doc.toString().indexOf(t)
    if (idx === -1) throw new Error(`Text "${t}" not found in document`)
    return idx
  }, text)
}

interface ElementDump {
  tag: string
  classes: string
  textContent: string
  innerText: string
  rect: { x: number; y: number; width: number; height: number }
  styles: Record<string, string>
  childCount: number
}

/** Dump all elements inside a .cm-line, with computed styles */
async function dumpLineElements(page: Page, lineText: string): Promise<ElementDump[]> {
  return page.evaluate(text => {
    const lines = document.querySelectorAll(".cm-line")
    let targetLine: Element | null = null
    for (const line of lines) {
      if (line.textContent?.includes("inline code")) {
        targetLine = line
        break
      }
    }
    if (!targetLine) throw new Error(`No .cm-line containing "${text}" found`)

    const results: any[] = []

    // First dump the line itself
    const lineStyles = getComputedStyle(targetLine)
    const lineRect = targetLine.getBoundingClientRect()
    results.push({
      tag: targetLine.tagName,
      classes: (targetLine as HTMLElement).className,
      textContent: targetLine.textContent,
      innerText: (targetLine as HTMLElement).innerText,
      rect: {
        x: Math.round(lineRect.x),
        y: Math.round(lineRect.y),
        width: Math.round(lineRect.width),
        height: Math.round(lineRect.height),
      },
      styles: {
        fontSize: lineStyles.fontSize,
        color: lineStyles.color,
        backgroundColor: lineStyles.backgroundColor,
        padding: lineStyles.padding,
        margin: lineStyles.margin,
        display: lineStyles.display,
      },
      childCount: targetLine.childNodes.length,
    })

    // Walk all child nodes (including text nodes)
    function walkNodes(parent: Node, depth: number) {
      for (const node of parent.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          const range = document.createRange()
          range.selectNodeContents(node)
          const rect = range.getBoundingClientRect()
          results.push({
            tag: "#text",
            classes: "",
            textContent: node.textContent,
            innerText: node.textContent,
            rect: {
              x: Math.round(rect.x * 10) / 10,
              y: Math.round(rect.y * 10) / 10,
              width: Math.round(rect.width * 10) / 10,
              height: Math.round(rect.height * 10) / 10,
            },
            styles: {},
            childCount: 0,
            depth,
          })
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as HTMLElement
          const styles = getComputedStyle(el)
          const rect = el.getBoundingClientRect()
          results.push({
            tag: el.tagName,
            classes: el.className,
            textContent: el.textContent,
            innerText: el.innerText ?? "",
            rect: {
              x: Math.round(rect.x * 10) / 10,
              y: Math.round(rect.y * 10) / 10,
              width: Math.round(rect.width * 10) / 10,
              height: Math.round(rect.height * 10) / 10,
            },
            styles: {
              fontSize: styles.fontSize,
              color: styles.color,
              backgroundColor: styles.backgroundColor,
              padding: styles.padding,
              margin: styles.margin,
              display: styles.display,
              width: styles.width,
              height: styles.height,
              borderRadius: styles.borderRadius,
              border: styles.border,
              boxSizing: styles.boxSizing,
              visibility: styles.visibility,
              overflow: styles.overflow,
              position: styles.position,
            },
            childCount: el.childNodes.length,
            depth,
          })
          // Recurse into children
          walkNodes(el, depth + 1)
        }
      }
    }

    walkNodes(targetLine, 1)
    return results
  }, lineText)
}

test.describe("inline code DOM probe", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("dump inline code line - cursor AWAY", async ({ page }) => {
    // Move cursor to start of document (away from inline code line)
    await setCursorPos(page, 0)
    // Small wait for decorations to settle
    await page.waitForTimeout(200)

    const elements = await dumpLineElements(page, "inline code")
    console.log("\n=== CURSOR AWAY FROM INLINE CODE LINE ===\n")
    for (const el of elements) {
      console.log(JSON.stringify(el, null, 2))
      console.log("---")
    }
  })

  test("dump inline code line - cursor ON the line", async ({ page }) => {
    // Move cursor to the inline code text itself
    const offset = await findTextOffset(page, "`inline code`")
    await setCursorPos(page, offset + 5) // inside the inline code
    await page.waitForTimeout(200)

    const elements = await dumpLineElements(page, "inline code")
    console.log("\n=== CURSOR ON INLINE CODE LINE ===\n")
    for (const el of elements) {
      console.log(JSON.stringify(el, null, 2))
      console.log("---")
    }
  })

  test("dump inline code CSS rules", async ({ page }) => {
    // Also dump all CSS rules that mention cm-md-code or InlineCode
    const cssInfo = await page.evaluate(() => {
      const rules: string[] = []
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) {
            const text = rule.cssText
            if (
              text.includes("cm-md-code") ||
              text.includes("InlineCode") ||
              text.includes("cm-md-hide") ||
              text.includes("inline-code") ||
              text.includes("CodeMark")
            ) {
              rules.push(text)
            }
          }
        } catch {
          // cross-origin stylesheets
        }
      }
      return rules
    })

    console.log("\n=== CSS RULES FOR INLINE CODE ===\n")
    for (const rule of cssInfo) {
      console.log(rule)
      console.log("---")
    }
  })
})
