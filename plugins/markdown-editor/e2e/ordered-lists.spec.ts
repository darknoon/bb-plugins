import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

/**
 * Wait for the document to stabilize — two consecutive animation frames
 * produce the same content. Catches deferred transactions from
 * updateListeners (like renumbering) without a fixed timeout.
 */
async function waitForDocStable(page: Page) {
  await page.waitForFunction(() => {
    return new Promise(resolve => {
      const view = (window as any).__editorView
      if (!view) return resolve(false)
      const first = view.state.doc.toString()
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve(view.state.doc.toString() === first)
        })
      })
    })
  })
}

/** Replace the entire editor document content and wait for renumbering. */
async function setDoc(page: Page, text: string) {
  await page.evaluate(t => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: t } })
  }, text)
  await waitForDocStable(page)
}

/** Get the full document text from CM6 */
async function getDocText(page: Page) {
  return page.evaluate(() => {
    const view = (window as any).__editorView
    if (!view) throw new Error("No CM6 EditorView found")
    return view.state.doc.toString()
  })
}

/** Type text at a given offset */
async function typeAt(page: Page, offset: number, text: string) {
  await page.evaluate(
    ({ pos, t }) => {
      const view = (window as any).__editorView
      if (!view) throw new Error("No CM6 EditorView found")
      view.dispatch({
        changes: { from: pos, insert: t },
        selection: { anchor: pos + t.length },
      })
      view.focus()
    },
    { pos: offset, t: text },
  )
  await waitForDocStable(page)
}

/** Delete a range in the document */
async function deleteRange(page: Page, from: number, to: number) {
  await page.evaluate(
    ({ f, t }) => {
      const view = (window as any).__editorView
      if (!view) throw new Error("No CM6 EditorView found")
      view.dispatch({
        changes: { from: f, to: t },
        selection: { anchor: f },
      })
      view.focus()
    },
    { f: from, t: to },
  )
  await waitForDocStable(page)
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

test.describe("ordered list renumbering", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("already-correct numbering is left alone", async ({ page }) => {
    await setDoc(page, "1. Alpha\n2. Beta\n3. Gamma\n")
    const doc = await getDocText(page)
    expect(doc).toBe("1. Alpha\n2. Beta\n3. Gamma\n")
  })

  test("renumbers 1,1,1 to 1,2,3", async ({ page }) => {
    await setDoc(page, "1. Alpha\n1. Beta\n1. Gamma\n")
    const doc = await getDocText(page)
    expect(doc).toBe("1. Alpha\n2. Beta\n3. Gamma\n")
  })

  test("preserves start number from first item", async ({ page }) => {
    await setDoc(page, "5. Alpha\n1. Beta\n1. Gamma\n")
    const doc = await getDocText(page)
    expect(doc).toBe("5. Alpha\n6. Beta\n7. Gamma\n")
  })

  test("separate lists renumber independently", async ({ page }) => {
    const input =
      "1. First list A\n1. First list B\n\nSome paragraph.\n\n1. Second list A\n1. Second list B\n"
    await setDoc(page, input)
    const doc = await getDocText(page)
    expect(doc).toContain("1. First list A\n2. First list B")
    expect(doc).toContain("1. Second list A\n2. Second list B")
  })

  test("nested ordered lists renumber independently", async ({ page }) => {
    const input = "1. Outer one\n1. Outer two\n   1. Inner one\n   1. Inner two\n1. Outer three\n"
    await setDoc(page, input)
    const doc = await getDocText(page)
    expect(doc).toContain("1. Outer one\n2. Outer two")
    expect(doc).toContain("   1. Inner one\n   2. Inner two")
    expect(doc).toContain("3. Outer three")
  })

  test("loose list (blank lines between items) stays one sequence", async ({ page }) => {
    await setDoc(page, "1. Alpha\n\n1. Beta\n\n1. Gamma\n")
    const doc = await getDocText(page)
    expect(doc).toBe("1. Alpha\n\n2. Beta\n\n3. Gamma\n")
  })

  test("renumbers after inserting a new item", async ({ page }) => {
    await setDoc(page, "1. Alpha\n2. Gamma\n")

    // Insert "2. Beta\n" between Alpha and Gamma
    const gammaOffset = await findTextOffset(page, "2. Gamma")
    await typeAt(page, gammaOffset, "2. Beta\n")

    const doc = await getDocText(page)
    expect(doc).toContain("1. Alpha")
    expect(doc).toContain("2. Beta")
    expect(doc).toContain("3. Gamma")
  })

  test("renumbers after deleting an item", async ({ page }) => {
    await setDoc(page, "1. Alpha\n2. Beta\n3. Gamma\n")

    // Delete the "2. Beta\n" line
    const betaOffset = await findTextOffset(page, "2. Beta")
    const gammaOffset = await findTextOffset(page, "3. Gamma")
    await deleteRange(page, betaOffset, gammaOffset)

    const doc = await getDocText(page)
    expect(doc).toBe("1. Alpha\n2. Gamma\n")
  })

  test("undo reverses both user edit and renumbering in one step", async ({ page }) => {
    // Set doc and clear history so undo only affects our test edits
    await page.evaluate(() => {
      const view = (window as any).__editorView
      const { Transaction } = (window as any).__cm
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "1. Alpha\n2. Beta\n3. Gamma\n" },
        annotations: [Transaction.addToHistory.of(false)],
      })
    })
    await waitForDocStable(page)

    // Change "1." to "11." — this triggers renumbering of items 2 and 3
    await page.evaluate(() => {
      const view = (window as any).__editorView
      view.dispatch({
        changes: { from: 0, to: 1, insert: "11" },
        selection: { anchor: 2 },
      })
      view.focus()
    })
    await waitForDocStable(page)

    let doc = await getDocText(page)
    expect(doc).toBe("11. Alpha\n12. Beta\n13. Gamma\n")

    // Undo should revert the user's edit; renumbering (addToHistory: false)
    // is not a separate undo step, so the listener re-renumbers to match
    await page.evaluate(() => {
      const { undo } = (window as any).__editorUndo
      const view = (window as any).__editorView
      undo({ state: view.state, dispatch: view.dispatch.bind(view) })
    })
    await waitForDocStable(page)

    doc = await getDocText(page)
    expect(doc).toBe("1. Alpha\n2. Beta\n3. Gamma\n")
  })

  test("handles paren-style markers", async ({ page }) => {
    await setDoc(page, "1) Alpha\n1) Beta\n1) Gamma\n")
    const doc = await getDocText(page)
    expect(doc).toBe("1) Alpha\n2) Beta\n3) Gamma\n")
  })

  test("different marker styles are separate lists", async ({ page }) => {
    // Period and paren lists don't merge
    await setDoc(page, "1. Period A\n2. Period B\n\n1) Paren A\n1) Paren B\n")
    const doc = await getDocText(page)
    expect(doc).toContain("1. Period A\n2. Period B")
    expect(doc).toContain("1) Paren A\n2) Paren B")
  })

  test("single-item list is not renumbered", async ({ page }) => {
    await setDoc(page, "42. Only item\n")
    const doc = await getDocText(page)
    expect(doc).toBe("42. Only item\n")
  })

  test("large start numbers work", async ({ page }) => {
    await setDoc(page, "99. Alpha\n1. Beta\n1. Gamma\n")
    const doc = await getDocText(page)
    expect(doc).toBe("99. Alpha\n100. Beta\n101. Gamma\n")
  })

  test("mixed bullet and ordered nesting", async ({ page }) => {
    const input = "- Bullet\n  1. Nested ordered A\n  1. Nested ordered B\n- Another bullet\n"
    await setDoc(page, input)
    const doc = await getDocText(page)
    expect(doc).toContain("  1. Nested ordered A\n  2. Nested ordered B")
    // Bullets are unchanged
    expect(doc).toContain("- Bullet")
    expect(doc).toContain("- Another bullet")
  })
})
