import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

/** Get the full document text from CM6 */
async function getDocText(page: Page) {
  return page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    return view.state.doc.toString()
  })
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

/** Set CM6 cursor position and wait for decorations to rebuild */
async function setCursorPos(page: Page, offset: number) {
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    view.dispatch({ selection: { anchor: pos } })
    view.focus()
  }, offset)
}

/**
 * Wait for the document to contain a specific string.
 * Used after interactions that trigger deferred transactions (checkbox toggle).
 */
async function waitForDocContaining(page: Page, text: string) {
  await page.waitForFunction(
    t => {
      const view = (window as any).__editorView
      return view && view.state.doc.toString().includes(t)
    },
    text,
    { timeout: 5000 },
  )
}

test.describe("checkbox toggle", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
    // Move cursor away from the task items so checkboxes render as widgets
    await setCursorPos(page, 0)
    // Wait for checkbox widgets to appear (decoration rebuild is async)
    await page.waitForSelector('[role="checkbox"]')
  })

  test("clicking unchecked checkbox toggles to checked", async ({ page }) => {
    // Verify initial state
    const before = await getDocText(page)
    expect(before).toContain("- [ ] Task item")

    // Find and click the unchecked checkbox
    const unchecked = page.locator('[role="checkbox"][aria-checked="false"]').first()
    await expect(unchecked).toBeVisible()
    await unchecked.click()

    // Wait for the dispatch to land, then verify
    await waitForDocContaining(page, "- [x] Task item")
    const after = await getDocText(page)
    expect(after).toContain("- [x] Task item")
  })

  test("clicking checked checkbox toggles to unchecked", async ({ page }) => {
    const before = await getDocText(page)
    expect(before).toContain("- [x] Completed task")

    const checked = page.locator('[role="checkbox"][aria-checked="true"]').first()
    await expect(checked).toBeVisible()
    await checked.click()

    await waitForDocContaining(page, "- [ ] Completed task")
    const after = await getDocText(page)
    expect(after).toContain("- [ ] Completed task")
  })

  test("double toggle returns to original state", async ({ page }) => {
    const before = await getDocText(page)
    expect(before).toContain("- [ ] Task item")

    // Check it
    const checkbox = page.locator(".cm-md-checkbox").first()
    await checkbox.click()
    await waitForDocContaining(page, "- [x] Task item")

    // Move cursor away so widget re-renders
    await setCursorPos(page, 0)

    // Uncheck it — need to re-query since the DOM was rebuilt
    const checkboxAgain = page.locator(".cm-md-checkbox").first()
    await checkboxAgain.click()
    await waitForDocContaining(page, "- [ ] Task item")

    const after = await getDocText(page)
    expect(after).toContain("- [ ] Task item")
  })

  test("checked task gets strikethrough styling, unchecked does not", async ({ page }) => {
    // The unchecked task text should not have strikethrough
    const taskItemOffset = await findTextOffset(page, "Task item")
    const uncheckedHasStrike = await page.evaluate(offset => {
      const view = (window as any).__editorView
      const coords = view.coordsAtPos(offset)
      if (!coords) return false
      const el = document.elementFromPoint(coords.left + 1, (coords.top + coords.bottom) / 2)
      if (!el) return false
      return el.closest(".cm-md-task-checked") !== null
    }, taskItemOffset)
    expect(uncheckedHasStrike).toBe(false)

    // The checked task text should have strikethrough
    const completedOffset = await findTextOffset(page, "Completed task")
    const checkedHasStrike = await page.evaluate(offset => {
      const view = (window as any).__editorView
      const coords = view.coordsAtPos(offset)
      if (!coords) return false
      const el = document.elementFromPoint(coords.left + 1, (coords.top + coords.bottom) / 2)
      if (!el) return false
      return el.closest(".cm-md-task-checked") !== null
    }, completedOffset)
    expect(checkedHasStrike).toBe(true)
  })
})
