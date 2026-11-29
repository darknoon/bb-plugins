import { test, expect } from "@playwright/test"

/**
 * Host → editor sync: an external edit (file watcher, agent) applied to the TextDocument
 * must land as a minimal change — cursor stays put, viewport doesn't jump, undo history
 * only holds the user's own edits. And editor → host must be ranged edits.
 */

test.beforeEach(async ({ page }) => {
  await page.goto("/")
  await page.waitForFunction(() => (window as any).__editorView && (window as any).__doc)
})

test("external edit above the cursor keeps cursor and viewport", async ({ page }) => {
  const line = page.locator(".cm-line", { hasText: "Another paragraph after a horizontal rule." })
  await line.scrollIntoViewIfNeeded()
  const box = (await line.boundingBox())!
  await page.mouse.click(box.x + 40, box.y + box.height / 2)
  await page.keyboard.type("XY")

  const before = await page.evaluate(() => {
    const view = (window as any).__editorView
    const head = view.state.selection.main.head
    const lineText = view.state.doc.lineAt(head).text
    return { head, lineText, top: view.coordsAtPos(head).top }
  })
  expect(before.lineText).toContain("XY")

  const inserted = "An agent inserted this paragraph at the top.\n\n"
  await page.evaluate(text => {
    const doc = (window as any).__doc
    doc.replaceContent(
      doc.content.replace("# Heading 1\n", "# Heading 1\n\n" + text).replace("Bare link:", "Bare link (edited):"),
    )
  }, inserted)

  const after = await page.evaluate(() => {
    const view = (window as any).__editorView
    const head = view.state.selection.main.head
    return { head, lineText: view.state.doc.lineAt(head).text, top: view.coordsAtPos(head).top, doc: view.state.doc.toString() }
  })
  expect(after.doc).toContain("An agent inserted this paragraph")
  expect(after.doc).toContain("Bare link (edited):")
  // Cursor shifted by exactly the inserted text — same spot in the same line.
  expect(after.head).toBe(before.head + inserted.length + 1)
  expect(after.lineText).toBe(before.lineText)
  // The line the user is on didn't move on screen.
  expect(Math.abs(after.top - before.top)).toBeLessThan(2)

  // Typing continues at the same place.
  await page.keyboard.type("Z")
  const text = await page.evaluate(() => (window as any).__editorView.state.doc.toString())
  expect(text).toContain("XYZ")

  // Undo removes the user's typing, never the external edit.
  await page.keyboard.press("Meta+z")
  const undone = await page.evaluate(() => (window as any).__editorView.state.doc.toString())
  expect(undone).toContain("An agent inserted this paragraph")
  expect(undone).not.toContain("XYZ")
})

test("typing emits ranged edits to the document", async ({ page }) => {
  const line = page.locator(".cm-line", { hasText: "Another paragraph after a horizontal rule." })
  await line.scrollIntoViewIfNeeded()
  const box = (await line.boundingBox())!
  await page.mouse.click(box.x + 40, box.y + box.height / 2)
  await page.evaluate(() => ((window as any).__docEvents.length = 0))
  await page.keyboard.type("q")
  const events = await page.evaluate(() => (window as any).__docEvents)
  expect(events).toHaveLength(1)
  expect(events[0]).toHaveLength(1)
  expect(events[0][0].text).toBe("q")
  expect(events[0][0].range.start).toEqual(events[0][0].range.end)
  const content = await page.evaluate(() => (window as any).__doc.content)
  const viewText = await page.evaluate(() => (window as any).__editorView.state.doc.toString())
  expect(content).toBe(viewText)
})

test("link clicks go to onOpenLink instead of window.open", async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).__opened = []
    window.open = ((url: string) => ((window as any).__opened.push(url), null)) as any
  })
  const link = page.locator(".cm-md-link", { hasText: "Link text" }).first()
  await link.scrollIntoViewIfNeeded()
  await page.locator(".cm-line", { hasText: "Another paragraph" }).click() // move cursor away
  await link.click()
  expect(await page.evaluate(() => (window as any).__openedLinks)).toEqual(["https://example.com"])
  expect(await page.evaluate(() => (window as any).__opened)).toEqual([])
})
