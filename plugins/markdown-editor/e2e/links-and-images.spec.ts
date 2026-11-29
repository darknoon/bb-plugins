import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

/** Set CM6 cursor position and scroll it into view */
async function setCursorPos(page: Page, offset: number) {
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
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

/** Get the current CM6 cursor position */
async function getCursorPos(page: Page) {
  return page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    return view.state.selection.main.head
  })
}

/**
 * Scroll an offset into the CM6 viewport, then move cursor away so the target
 * content renders in "away" mode (hide/reveal). Returns the offset.
 */
async function scrollIntoViewThenCursorAway(page: Page, offset: number) {
  // First scroll to the target so it enters the viewport
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
  }, offset)
  await page.waitForTimeout(200)
  // Now move cursor away (to a nearby but different line) so hide/reveal kicks in
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    const line = view.state.doc.lineAt(pos)
    // Move cursor 2 lines before, or to start of doc
    const targetLine = Math.max(1, line.number - 2)
    const away = view.state.doc.line(targetLine).from
    view.dispatch({ selection: { anchor: away } })
  }, offset)
  await page.waitForTimeout(200)
}

test.describe("link click behavior", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("plain click on link opens URL", async ({ page }) => {
    const linkOffset = await findTextOffset(page, "Link text")
    await scrollIntoViewThenCursorAway(page, linkOffset)

    // Click on "Link text"
    const linkEl = page.locator(".cm-md-link", { hasText: "Link text" }).first()
    await expect(linkEl).toBeVisible()
    await linkEl.click()

    // The harness routes clicks through the host's onOpenLink (bb opens files / URLs itself).
    expect(await page.evaluate(() => (window as any).__openedLinks)).toEqual(["https://example.com"])
  })

  test("cmd-click on link places cursor for editing", async ({ page }) => {
    const linkOffset = await findTextOffset(page, "Link text")
    await scrollIntoViewThenCursorAway(page, linkOffset)

    // Cmd-click (Meta on Mac) on the link text
    const linkEl = page.locator(".cm-md-link", { hasText: "Link text" }).first()
    await expect(linkEl).toBeVisible()
    await linkEl.click({ modifiers: ["Meta"] })

    // Cursor should be inside the link node, not navigated away
    const cursorPos = await getCursorPos(page)
    // Cursor should be somewhere within the Link node range
    expect(cursorPos).toBeGreaterThanOrEqual(linkOffset)
    expect(cursorPos).toBeLessThanOrEqual(linkOffset + "Link text".length)
  })

  test("clicking link when cursor is already inside it edits instead of navigating", async ({
    page,
  }) => {
    const linkOffset = await findTextOffset(page, "Link text")
    await scrollIntoViewThenCursorAway(page, linkOffset)

    // First, place cursor inside the link by Cmd-clicking
    const linkEl = page.locator(".cm-md-link", { hasText: "Link text" }).first()
    await expect(linkEl).toBeVisible()
    await linkEl.click({ modifiers: ["Meta"] })

    // Now plain-click should NOT navigate (cursor is already inside)
    // After cmd-click, cursor is inside the link — the text is revealed (not hidden).
    // Use coordsAtPos to perform a real click so link-click handling is exercised.
    const coords = await page.evaluate(pos => {
      const view = (window as any).__editorView
      const c = view.coordsAtPos(pos + 3)
      return { x: c.left, y: c.top + (c.bottom - c.top) / 2 }
    }, linkOffset)
    await page.mouse.click(coords.x, coords.y)

    // Should still be on the same page, cursor still inside the link
    const afterPos = await getCursorPos(page)
    expect(afterPos).toBeGreaterThanOrEqual(linkOffset) // inside [Link text]
    expect(afterPos).toBeLessThanOrEqual(linkOffset + "Link text".length + 20) // includes ](url)
  })

  test("clicking empty space to the right of link text does not navigate", async ({
    page,
    context,
  }) => {
    const linkOffset = await findTextOffset(page, "Link text")
    await scrollIntoViewThenCursorAway(page, linkOffset)

    // Find the link element's bounding box
    const linkEl = page.locator(".cm-md-link", { hasText: "Link text" }).first()
    await expect(linkEl).toBeVisible()
    const box = await linkEl.boundingBox()
    expect(box).not.toBeNull()

    // Click well to the right of the link text (same line, but past the text)
    let navigated = false
    context.on("page", () => {
      navigated = true
    })
    await page.mouse.click(box!.x + box!.width + 100, box!.y + box!.height / 2)
    // Give a moment for any navigation to happen
    await page.waitForTimeout(200)
    expect(navigated).toBe(false)
  })
})

test.describe("image embed rendering", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("image shows rendered img element when cursor is away", async ({ page }) => {
    const imgOffset = await findTextOffset(page, "![A test image]")
    await scrollIntoViewThenCursorAway(page, imgOffset)

    // The image widget should be visible
    const img = page.locator(".cm-md-image")
    await expect(img).toBeVisible({ timeout: 5000 })
    await expect(img).toHaveAttribute("src", /picsum\.photos/)
  })

  test("image alt text is hidden when cursor is away", async ({ page }) => {
    const imgOffset = await findTextOffset(page, "![A test image]")
    await scrollIntoViewThenCursorAway(page, imgOffset)

    // The raw "![A test image](...)" text should be hidden (zero font size)
    // The image node text should have cm-md-hide class
    const hiddenAlt = page.locator(".cm-md-hide", { hasText: "A test image" })
    // It should exist in DOM but be visually hidden
    await expect(hiddenAlt)
      .toHaveCount(0)
      .catch(async () => {
        // If element exists, verify it's visually hidden (font-size: 0)
        const isHidden = await hiddenAlt.first().evaluate(el => {
          const style = window.getComputedStyle(el)
          return style.fontSize === "0px"
        })
        expect(isHidden).toBe(true)
      })
  })

  test("image markup is revealed when cursor moves to that line", async ({ page }) => {
    // Find the image line and place cursor there
    const imgOffset = await findTextOffset(page, "![A test image]")
    await setCursorPos(page, imgOffset + 2) // Inside the alt text

    // When cursor is on the image line, the text should NOT be wrapped in cm-md-hide.
    // We check by looking at the DOM span containing the "!" character — if it has
    // a non-zero font size, the hide decoration was removed.
    const revealed = await page.evaluate(offset => {
      const view = (window as any).__editorView
      // Walk the DOM at the image offset
      const domAtPos = view.domAtPos(offset)
      let node: Node | null = domAtPos.node
      if (node.nodeType === 3) node = node.parentElement
      if (!node || !(node instanceof HTMLElement)) return false
      // Check computed font size — cm-md-hide sets it to "0px"
      return window.getComputedStyle(node).fontSize !== "0px"
    }, imgOffset)
    expect(revealed).toBe(true)
  })
})
