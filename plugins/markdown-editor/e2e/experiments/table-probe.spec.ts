import { test } from "@playwright/test"

test("table hide/reveal probe", async ({ page }) => {
  await page.goto("/")
  await page.waitForFunction(() => (window as any).__editorView != null)

  // Find the table and place cursor AFTER it (so table is visible but cursor is away)
  await page.evaluate(() => {
    const view = (window as any).__editorView
    const { syntaxTree } = (window as any).__cm
    const tree = syntaxTree(view.state)
    let tableEnd = 0
    tree.iterate({
      enter(node: any) {
        if (node.name === "Table") tableEnd = node.to
      },
    })
    // Place cursor a couple lines after the table
    const afterTable = Math.min(tableEnd + 50, view.state.doc.length)
    view.dispatch({
      selection: { anchor: afterTable },
      scrollIntoView: true,
    })
  })
  await page.waitForTimeout(500)

  // Now check visible ranges and decorations
  const info = await page.evaluate(() => {
    const view = (window as any).__editorView
    const { syntaxTree } = (window as any).__cm
    const tree = syntaxTree(view.state)

    let tableFrom = 0
    let tableTo = 0
    tree.iterate({
      enter(node: any) {
        if (node.name === "Table") {
          tableFrom = node.from
          tableTo = node.to
        }
      },
    })

    const visibleRanges = view.visibleRanges.map((r: any) => ({ from: r.from, to: r.to }))
    const tableInView = visibleRanges.some((r: any) => r.from <= tableTo && r.to >= tableFrom)

    const editor = document.querySelector(".cm-editor")!
    const tableWidgets = editor.querySelectorAll(".cm-md-table-wrapper").length
    const hiddenLines = editor.querySelectorAll(".cm-md-hide-line").length

    return { tableFrom, tableTo, visibleRanges, tableInView, tableWidgets, hiddenLines }
  })
  console.log("Info:", JSON.stringify(info, null, 2))
})
