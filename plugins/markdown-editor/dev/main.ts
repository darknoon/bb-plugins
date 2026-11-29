import { Transaction } from "@codemirror/state"
import { syntaxTree } from "@codemirror/language"
import { EditorView } from "@codemirror/view"
import { undo, redo } from "@codemirror/commands"
import { markdownEditor, wikilinks, hashtags, highlight, StringTextDocument, textDocumentSync } from "../src/md-editor"
import {
  getFormatting,
  toggleBold,
  toggleItalic,
  toggleCode,
  toggleStrikethrough,
  toggleHeading,
  toggleBulletList,
  toggleTaskList,
  setLink,
  unsetLink,
} from "../src/md-editor/commands"

const sampleDoc = `# Heading 1

## Heading 2

Some regular text with **bold**, *italic*, and ***bold italic*** words. This paragraph is intentionally longer so we can see how soft wrapping behaves when a line of prose extends past the editor width — it should wrap naturally without any horizontal scrollbar.

A paragraph with ~~strikethrough~~ and \`inline code\` in it. Markdown editors need to handle inline formatting gracefully across wrapped lines, making sure decorations don't break when text reflows to a new visual line.

- Bullet one
- Bullet two
  - Nested bullet

1. First
2. Second

## Todo

- [ ] Task item
- [x] Completed task
- [ ] Another task

> A blockquote with **bold** inside. Blockquotes often span multiple lines in practice, so it's important that the left border and indentation carry through when the text wraps.
>
> A second paragraph within the same blockquote, to test that multi-paragraph quotes render correctly with consistent styling.

[Link text](https://example.com)

\`\`\`js
const x = 42
console.log(x)
\`\`\`

---

Another paragraph after a horizontal rule.

![A test image](https://picsum.photos/seed/mdeditor/600/200)

| Feature | Status | Notes |
| --- | --- | --- |
| **Bold** / *italic* | ✅ | HighlightStyle |
| Headings | ✅ | ViewPlugin |
| ~~Tables~~ | ✅ | GFM + \`widget\` |

## Obsidian Features

A [[wikilink]] to another note.

A [[target note|display text]] with alias.

Transclusion: ![[embedded note]]

A #tag and another #nested/tag.

Some ==highlighted text== in a paragraph.

Bare link: https://example.com and www.example.com in text.
`

const params = new URLSearchParams(location.search)
const dark = params.get("theme") === "dark"
if (dark) document.documentElement.classList.add("dark")

// The editor is bound to a TextDocument the way hosts use it, so tests can apply
// "external" edits (window.__doc.replaceContent) and watch edits flow out (__docEvents).
const textDoc = new StringTextDocument(sampleDoc)
const docEvents: unknown[] = []
textDoc.onDidChange(e => docEvents.push(e.edits))
const openedLinks: string[] = []

const view = new EditorView({
  doc: sampleDoc,
  extensions: [
    markdownEditor({
      mdExtensions: [wikilinks(), hashtags(), highlight()],
      dark,
      onOpenLink: href => {
        openedLinks.push(href)
        return true
      },
    }),
    textDocumentSync(textDoc),
    // Like a host panel: the editor fills its box and scrolls inside .cm-scroller.
    EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { overflow: "auto" } }),
  ],
  parent: document.getElementById("editor")!,
})
;(window as any).__doc = textDoc
;(window as any).__docEvents = docEvents
;(window as any).__openedLinks = openedLinks

// Expose for Playwright tests
;(window as any).__editorView = view
;(window as any).__editorUndo = { undo, redo }
;(window as any).__cm = { Transaction, syntaxTree }
;(window as any).__commands = {
  getFormatting,
  toggleBold,
  toggleItalic,
  toggleCode,
  toggleStrikethrough,
  toggleHeading,
  toggleBulletList,
  toggleTaskList,
  setLink,
  unsetLink,
}

// --- Toolbar ---
const toolbarEl = document.getElementById("toolbar")!

type ToolbarItem = {
  label: string
  run: () => void
  isActive?: (ctx: ReturnType<typeof getFormatting>) => boolean
}

const items: ToolbarItem[] = [
  { label: "H1", run: () => toggleHeading(1)(view), isActive: ctx => ctx.heading === 1 },
  { label: "H2", run: () => toggleHeading(2)(view), isActive: ctx => ctx.heading === 2 },
  { label: "B", run: () => toggleBold(view), isActive: ctx => ctx.bold },
  { label: "I", run: () => toggleItalic(view), isActive: ctx => ctx.italic },
  { label: "~S~", run: () => toggleStrikethrough(view), isActive: ctx => ctx.strikethrough },
  { label: "<>", run: () => toggleCode(view), isActive: ctx => ctx.code },
  { label: "• List", run: () => toggleBulletList(view), isActive: ctx => ctx.bulletList },
  { label: "☐ Task", run: () => toggleTaskList(view), isActive: ctx => ctx.taskList },
  { label: "Unlink", run: () => unsetLink(view) },
  { label: "Undo", run: () => undo(view) },
  { label: "Redo", run: () => redo(view) },
]

const buttons: HTMLButtonElement[] = []
for (const item of items) {
  const btn = document.createElement("button")
  btn.textContent = item.label
  btn.style.cssText =
    "padding:4px 8px;border:1px solid var(--border);border-radius:4px;cursor:pointer;background:transparent;color:var(--foreground)"
  btn.onmousedown = e => {
    e.preventDefault() // don't steal focus
    item.run()
  }
  toolbarEl.appendChild(btn)
  buttons.push(btn)
}

// Update active state on every transaction
view.dom.addEventListener("keyup", updateToolbar)
view.dom.addEventListener("mouseup", updateToolbar)

view.dom.addEventListener("input", updateToolbar)

function updateToolbar() {
  const ctx = getFormatting(view.state)
  for (let i = 0; i < items.length; i++) {
    const active = items[i].isActive?.(ctx)
    buttons[i].style.background = active ? "var(--primary)" : "transparent"
    buttons[i].style.color = active ? "var(--primary-foreground)" : "var(--foreground)"
  }
}
updateToolbar()
