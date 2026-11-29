import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

/**
 * Regression test for buildBlockWidgetDecos sort order.
 *
 * When Images appear inside Table cells (e.g. `![](img.png)` in a markdown table),
 * the lezer tree iteration doesn't guarantee monotonic `node.to` order across
 * sibling/nested nodes. RangeSetBuilder requires sorted positions, so the editor
 * would crash with "Ranges must be added sorted by `from` position and `startSide`".
 *
 * The fix collects all decorations into an array, sorts by position, then adds
 * them to the builder.
 */

/** Replace the entire document content */
async function setDoc(page: Page, doc: string) {
  await page.evaluate(d => {
    const view = (window as any).__editorView
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: d },
    })
  }, doc)
}

/** Get the document text */
async function getDoc(page: Page): Promise<string> {
  return page.evaluate(() => (window as any).__editorView.state.doc.toString())
}

/** Wait for the syntax tree to be fully parsed */
async function waitForParse(page: Page) {
  await page.evaluate(() => {
    const { syntaxTree } = (window as any).__cm
    const view = (window as any).__editorView
    // Force a full parse
    syntaxTree(view.state).iterate({ enter() {} })
  })
  // Give the ViewPlugin a transaction cycle to rebuild decorations
  await page.evaluate(() => {
    const view = (window as any).__editorView
    // Trigger a no-op transaction so the decoration field updates
    view.dispatch({ selection: { anchor: 0 } })
  })
}

// The exact markdown from the layout plan's Baseline Screenshots section
// that triggered the original crash — images inside table cells
const TABLE_WITH_IMAGES = `## Baseline Screenshots

| Page     | URL                                              | Baseline                                  |
| -------- | ------------------------------------------------ | ----------------------------------------- |
| Home     | \`https://example.com/\`                           | ![](../screenshots/baseline-home.png)     |
| Chat     | \`https://example.com/chats/abc123\`               | ![](../screenshots/baseline-chat.png)     |
| Files    | \`https://example.com/files/\`                     | ![](../screenshots/baseline-files.png)    |
| Markdown | \`https://example.com/files/CHANGELOG.md\`         | ![](../screenshots/baseline-markdown.png) |
| Canvas   | \`https://example.com/files/example.canvas\`       | ![](../screenshots/baseline-canvas.png)   |
| Settings | \`https://example.com/settings\`                   | ![](../screenshots/baseline-settings.png) |

Some text after the table.
`

// Simpler variant: one image in a table cell
const SIMPLE_TABLE_WITH_IMAGE = `# Test

| Col A | Col B |
| ----- | ----- |
| text  | ![img](https://example.com/img.png) |

Done.
`

// Multiple tables with images interspersed
const COMPLEX_MIXED = `# Document

![standalone](https://example.com/top.png)

| A | B |
| - | - |
| x | ![](https://example.com/1.png) |

Some middle text.

![another standalone](https://example.com/mid.png)

| C | D |
| - | - |
| y | ![](https://example.com/2.png) |
| z | ![](https://example.com/3.png) |

End.
`

// Table without images (should still work fine)
const PLAIN_TABLE = `# Plain

| Header 1 | Header 2 |
| -------- | -------- |
| Cell 1   | Cell 2   |
| Cell 3   | Cell 4   |
`

test.describe("table with images — decoration sort order", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("does not crash when loading table with images in cells (layout plan pattern)", async ({
    page,
  }) => {
    // Register error listener BEFORE triggering parse so we capture the full window
    const errors: string[] = []
    page.on("pageerror", err => errors.push(err.message))

    // This is the exact pattern that caused the crash
    await setDoc(page, TABLE_WITH_IMAGES)
    await waitForParse(page)

    // If we get here without error, the fix works.
    // Verify document is intact
    const doc = await getDoc(page)
    expect(doc).toContain("Baseline Screenshots")
    expect(doc).toContain("baseline-home.png")
    expect(doc).toContain("Some text after the table")

    // Verify the editor is still interactive — move cursor around
    await page.evaluate(() => {
      const view = (window as any).__editorView
      view.dispatch({ selection: { anchor: view.state.doc.length - 1 } })
    })

    // Trigger another decoration rebuild and verify no errors accumulated
    await page.evaluate(() => {
      const view = (window as any).__editorView
      view.dispatch({ selection: { anchor: 0 } })
    })
    await page.waitForTimeout(100)
    expect(errors).toEqual([])
  })

  test("handles simple table with one image cell", async ({ page }) => {
    await setDoc(page, SIMPLE_TABLE_WITH_IMAGE)
    await waitForParse(page)

    const doc = await getDoc(page)
    expect(doc).toContain("example.com/img.png")
    expect(doc).toContain("Done.")
  })

  test("handles multiple tables and standalone images mixed", async ({ page }) => {
    await setDoc(page, COMPLEX_MIXED)
    await waitForParse(page)

    const doc = await getDoc(page)
    expect(doc).toContain("example.com/1.png")
    expect(doc).toContain("example.com/2.png")
    expect(doc).toContain("example.com/3.png")
    expect(doc).toContain("standalone")
    expect(doc).toContain("End.")
  })

  test("plain table without images still works", async ({ page }) => {
    await setDoc(page, PLAIN_TABLE)
    await waitForParse(page)

    const doc = await getDoc(page)
    expect(doc).toContain("Header 1")
    expect(doc).toContain("Cell 4")
  })

  test("cursor navigation through table-with-images doesn't crash", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", err => errors.push(err.message))

    await setDoc(page, TABLE_WITH_IMAGES)
    await waitForParse(page)

    // Move cursor through various positions in the document
    const docLen = await page.evaluate(() => (window as any).__editorView.state.doc.length)

    // Step through 20 evenly-spaced positions
    for (let i = 0; i < 20; i++) {
      const pos = Math.floor((i / 20) * docLen)
      await page.evaluate(p => {
        const view = (window as any).__editorView
        view.dispatch({ selection: { anchor: p } })
      }, pos)
    }

    await page.waitForTimeout(100)
    expect(errors).toEqual([])
  })

  test("editing inside a table cell with an image doesn't crash", async ({ page }) => {
    await setDoc(page, SIMPLE_TABLE_WITH_IMAGE)
    await waitForParse(page)

    // Find "text" in the table and place cursor there
    const offset = await page.evaluate(() => {
      const view = (window as any).__editorView
      return view.state.doc.toString().indexOf("| text")
    })

    // Type into the cell
    await page.evaluate(
      ({ off }) => {
        const view = (window as any).__editorView
        view.dispatch({
          changes: { from: off + 2, insert: "EDITED " },
          selection: { anchor: off + 9 },
        })
      },
      { off: offset },
    )

    const doc = await getDoc(page)
    expect(doc).toContain("EDITED text")
  })
})
