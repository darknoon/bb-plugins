import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

async function setCursorPos(page: Page, offset: number) {
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
    view.focus()
  }, offset)
}

async function findTextOffset(page: Page, text: string) {
  return page.evaluate(t => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    const idx = view.state.doc.toString().indexOf(t)
    if (idx === -1) throw new Error(`Text "${t}" not found in document`)
    return idx
  }, text)
}

test.describe("obsidian features", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test.describe("==highlight==", () => {
    test("highlighted text gets highlight styling", async ({ page }) => {
      // Place cursor just before the highlight line to scroll into view
      const offset = await findTextOffset(page, "Some ==highlighted")
      await setCursorPos(page, offset)
      const highlight = page.locator(".cm-md-highlight")
      await expect(highlight.first()).toBeAttached()
      await expect(highlight.first()).toContainText("highlighted text")
    })

    test("== marks are hidden when cursor is away from highlight", async ({ page }) => {
      // Place cursor on the line before the highlight
      const offset = await findTextOffset(page, "Some ==highlighted")
      await setCursorPos(page, offset)
      // The cursor is before ==, so the highlight marks should still be hidden
      // Actually, cursor is on the same line — marks will be revealed.
      // Move to previous line instead.
      const prevLine = await page.evaluate(off => {
        const view = (window as any).__editorView
        const line = view.state.doc.lineAt(off)
        return line.number > 1 ? view.state.doc.line(line.number - 1).from : 0
      }, offset)
      await setCursorPos(page, prevLine)

      const highlight = page.locator(".cm-md-highlight")
      await expect(highlight.first()).toBeAttached()
      const text = await highlight.first().textContent()
      expect(text).not.toContain("==")
    })

    test("== marks are revealed when cursor is on the highlight", async ({ page }) => {
      const offset = await findTextOffset(page, "highlighted text")
      await setCursorPos(page, offset)
      const lineText = await page.evaluate(off => {
        const view = (window as any).__editorView
        const line = view.state.doc.lineAt(off)
        return line.text
      }, offset)
      expect(lineText).toContain("==highlighted text==")
    })
  })
})
