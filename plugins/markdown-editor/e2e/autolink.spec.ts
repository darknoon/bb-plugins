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

test.describe("autolinks", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
    // Scroll to the autolink content
    const offset = await findTextOffset(page, "Bare link:")
    await setCursorPos(page, offset)
  })

  test("bare https URL gets autolink styling", async ({ page }) => {
    const autolinks = page.locator(".cm-md-autolink")
    await expect(autolinks.first()).toBeAttached()
    const texts = await autolinks.allTextContents()
    expect(texts.some(t => t.includes("https://example.com"))).toBe(true)
  })

  test("www URL gets autolink styling", async ({ page }) => {
    const autolinks = page.locator(".cm-md-autolink")
    await expect(autolinks.first()).toBeAttached()
    const texts = await autolinks.allTextContents()
    expect(texts.some(t => t.includes("www.example.com"))).toBe(true)
  })

  test("URL inside [link](url) does NOT get autolink class", async ({ page }) => {
    const autolinks = page.locator(".cm-md-autolink")
    const count = await autolinks.count()
    for (let i = 0; i < count; i++) {
      const el = autolinks.nth(i)
      const isInsideLink = await el.evaluate(e => e.closest(".cm-md-link") !== null)
      expect(isInsideLink).toBe(false)
    }
  })
})
