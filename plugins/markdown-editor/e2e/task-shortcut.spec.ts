import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

async function getDocText(page: Page) {
  return page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    return view.state.doc.toString()
  })
}

async function setCursorPos(page: Page, offset: number) {
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    view.dispatch({ selection: { anchor: pos } })
    view.focus()
  }, offset)
}

/** Replace the entire document with the given text and place cursor at the end */
async function setDoc(page: Page, text: string) {
  await page.evaluate(t => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: t },
      selection: { anchor: t.length },
    })
    view.focus()
  }, text)
}

test.describe("task shortcut", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("typing [ ] and space converts to - [ ] with checkbox", async ({ page }) => {
    await setDoc(page, "")
    const editor = page.locator(".cm-content")

    await editor.pressSequentially("[ ] hello")

    const doc = await getDocText(page)
    expect(doc).toBe("- [ ] hello")

    // Move cursor away so the checkbox widget renders
    await setCursorPos(page, 0)
    const checkbox = page.locator('[role="checkbox"]')
    await expect(checkbox).toBeVisible()
  })

  test("typing [x] and space converts to - [x] ", async ({ page }) => {
    await setDoc(page, "")
    const editor = page.locator(".cm-content")

    await editor.pressSequentially("[x] done")

    const doc = await getDocText(page)
    expect(doc).toBe("- [x] done")
  })

  test("preserves leading indentation", async ({ page }) => {
    await setDoc(page, "  ")
    await setCursorPos(page, 2)
    const editor = page.locator(".cm-content")

    await editor.pressSequentially("[ ] indented")

    const doc = await getDocText(page)
    expect(doc).toBe("  - [ ] indented")
  })

  test("does not trigger mid-line", async ({ page }) => {
    await setDoc(page, "some text ")
    await setCursorPos(page, 10)
    const editor = page.locator(".cm-content")

    await editor.pressSequentially("[ ] nope")

    const doc = await getDocText(page)
    expect(doc).toContain("some text [ ] nope")
  })
})
