import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"

async function setCursor(page: Page, offset: number) {
  await page.evaluate(pos => {
    const view = (window as any).__editorView
    view.dispatch({ selection: { anchor: pos } })
    view.focus()
  }, offset)
}

async function findText(page: Page, text: string): Promise<number> {
  return page.evaluate(t => {
    const view = (window as any).__editorView
    const idx = view.state.doc.toString().indexOf(t)
    if (idx === -1) throw new Error(`"${t}" not found`)
    return idx
  }, text)
}

async function getFormatting(page: Page) {
  return page.evaluate(() => {
    const { getFormatting } = (window as any).__commands
    const view = (window as any).__editorView
    return getFormatting(view.state)
  })
}

async function getDoc(page: Page): Promise<string> {
  return page.evaluate(() => (window as any).__editorView.state.doc.toString())
}

async function setDocAndCursor(page: Page, doc: string, anchor: number, head?: number) {
  await page.evaluate(
    ({ doc, anchor, head }) => {
      const view = (window as any).__editorView
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: doc },
        selection: { anchor, head: head ?? anchor },
      })
    },
    { doc, anchor, head },
  )
}

async function runCommand(page: Page, cmd: string) {
  await page.evaluate(cmd => {
    const view = (window as any).__editorView
    const commands = (window as any).__commands
    commands[cmd](view)
  }, cmd)
}

// ---------------------------------------------------------------------------
// Task 1: getFormatting()
// ---------------------------------------------------------------------------

test.describe("getFormatting", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("detects bold", async ({ page }) => {
    const offset = await findText(page, "bold")
    await setCursor(page, offset + 1) // inside the word "bold"
    const ctx = await getFormatting(page)
    expect(ctx.bold).toBe(true)
    expect(ctx.italic).toBe(false)
  })

  test("detects italic", async ({ page }) => {
    const offset = await findText(page, "*italic*")
    await setCursor(page, offset + 2) // inside "italic"
    const ctx = await getFormatting(page)
    expect(ctx.italic).toBe(true)
  })

  test("detects heading level", async ({ page }) => {
    const offset = await findText(page, "# Heading 1")
    await setCursor(page, offset + 5)
    const ctx = await getFormatting(page)
    expect(ctx.heading).toBe(1)
  })

  test("detects heading 2", async ({ page }) => {
    const offset = await findText(page, "## Heading 2")
    await setCursor(page, offset + 5)
    const ctx = await getFormatting(page)
    expect(ctx.heading).toBe(2)
  })

  test("detects inline code", async ({ page }) => {
    const offset = await findText(page, "inline code")
    await setCursor(page, offset + 3)
    const ctx = await getFormatting(page)
    expect(ctx.code).toBe(true)
  })

  test("detects bullet list", async ({ page }) => {
    const offset = await findText(page, "Bullet one")
    await setCursor(page, offset + 1)
    const ctx = await getFormatting(page)
    expect(ctx.bulletList).toBe(true)
    expect(ctx.taskList).toBe(false)
  })

  test("detects task list", async ({ page }) => {
    const offset = await findText(page, "Task item")
    await setCursor(page, offset + 1)
    const ctx = await getFormatting(page)
    expect(ctx.taskList).toBe(true)
    expect(ctx.bulletList).toBe(true)
  })

  test("detects link", async ({ page }) => {
    const offset = await findText(page, "Link text")
    await setCursor(page, offset + 2)
    const ctx = await getFormatting(page)
    expect(ctx.link).toBe(true)
  })

  test("detects strikethrough", async ({ page }) => {
    const offset = await findText(page, "strikethrough")
    await setCursor(page, offset + 3)
    const ctx = await getFormatting(page)
    expect(ctx.strikethrough).toBe(true)
  })

  test("returns defaults on plain text", async ({ page }) => {
    const offset = await findText(page, "Some regular text")
    await setCursor(page, offset + 3)
    const ctx = await getFormatting(page)
    expect(ctx.bold).toBe(false)
    expect(ctx.italic).toBe(false)
    expect(ctx.heading).toBe(0)
    expect(ctx.code).toBe(false)
    expect(ctx.link).toBe(false)
    expect(ctx.bulletList).toBe(false)
    expect(ctx.taskList).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Task 2: Inline formatting toggles
// ---------------------------------------------------------------------------

test.describe("toggleBold", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("wraps selection in **", async ({ page }) => {
    await setDocAndCursor(page, "hello world", 0, 5)
    await runCommand(page, "toggleBold")
    expect(await getDoc(page)).toBe("**hello** world")
  })

  test("unwraps already bolded selection", async ({ page }) => {
    await setDocAndCursor(page, "**hello** world", 2, 7)
    await runCommand(page, "toggleBold")
    expect(await getDoc(page)).toBe("hello world")
  })

  test("inserts empty bold pair with no selection", async ({ page }) => {
    await setDocAndCursor(page, "hello world", 5)
    await runCommand(page, "toggleBold")
    expect(await getDoc(page)).toBe("hello**** world")
  })
})

test.describe("toggleItalic", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("wraps selection in *", async ({ page }) => {
    await setDocAndCursor(page, "hello world", 0, 5)
    await runCommand(page, "toggleItalic")
    expect(await getDoc(page)).toBe("*hello* world")
  })
})

test.describe("toggleCode", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("wraps selection in backticks", async ({ page }) => {
    await setDocAndCursor(page, "hello world", 0, 5)
    await runCommand(page, "toggleCode")
    expect(await getDoc(page)).toBe("`hello` world")
  })
})

// ---------------------------------------------------------------------------
// Task 3: Line-level toggles and link commands
// ---------------------------------------------------------------------------

test.describe("toggleHeading", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("adds heading prefix", async ({ page }) => {
    await setDocAndCursor(page, "hello", 2)
    await page.evaluate(() => {
      const view = (window as any).__editorView
      const { toggleHeading } = (window as any).__commands
      toggleHeading(1)(view)
    })
    expect(await getDoc(page)).toBe("# hello")
  })

  test("removes heading prefix when already that level", async ({ page }) => {
    await setDocAndCursor(page, "# hello", 4)
    await page.evaluate(() => {
      const view = (window as any).__editorView
      const { toggleHeading } = (window as any).__commands
      toggleHeading(1)(view)
    })
    expect(await getDoc(page)).toBe("hello")
  })

  test("replaces different heading level", async ({ page }) => {
    await setDocAndCursor(page, "## hello", 4)
    await page.evaluate(() => {
      const view = (window as any).__editorView
      const { toggleHeading } = (window as any).__commands
      toggleHeading(1)(view)
    })
    expect(await getDoc(page)).toBe("# hello")
  })
})

test.describe("toggleBulletList", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("adds bullet prefix", async ({ page }) => {
    await setDocAndCursor(page, "hello", 2)
    await runCommand(page, "toggleBulletList")
    expect(await getDoc(page)).toBe("- hello")
  })

  test("removes bullet prefix", async ({ page }) => {
    await setDocAndCursor(page, "- hello", 4)
    await runCommand(page, "toggleBulletList")
    expect(await getDoc(page)).toBe("hello")
  })
})

test.describe("toggleTaskList", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("adds task prefix", async ({ page }) => {
    await setDocAndCursor(page, "hello", 2)
    await runCommand(page, "toggleTaskList")
    expect(await getDoc(page)).toBe("- [ ] hello")
  })

  test("upgrades bullet to task", async ({ page }) => {
    await setDocAndCursor(page, "- hello", 4)
    await runCommand(page, "toggleTaskList")
    expect(await getDoc(page)).toBe("- [ ] hello")
  })

  test("removes task prefix", async ({ page }) => {
    await setDocAndCursor(page, "- [ ] hello", 8)
    await runCommand(page, "toggleTaskList")
    expect(await getDoc(page)).toBe("hello")
  })
})

test.describe("setLink / unsetLink", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector(".cm-editor")
  })

  test("wraps selection as link", async ({ page }) => {
    await setDocAndCursor(page, "click here", 0, 10)
    await page.evaluate(() => {
      const view = (window as any).__editorView
      const { setLink } = (window as any).__commands
      setLink("https://example.com")(view)
    })
    expect(await getDoc(page)).toBe("[click here](https://example.com)")
  })
})
