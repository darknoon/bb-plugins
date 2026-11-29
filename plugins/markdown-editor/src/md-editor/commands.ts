import { syntaxTree } from "@codemirror/language"
import type { EditorState } from "@codemirror/state"
import type { Command, EditorView } from "@codemirror/view"

export interface FormattingContext {
  bold: boolean
  italic: boolean
  code: boolean
  strikethrough: boolean
  heading: number // 0 = none, 1-6
  bulletList: boolean
  taskList: boolean
  link: boolean
}

const defaultContext: FormattingContext = {
  bold: false,
  italic: false,
  code: false,
  strikethrough: false,
  heading: 0,
  bulletList: false,
  taskList: false,
  link: false,
}

/**
 * Read the formatting context at the cursor position by walking the
 * lezer syntax tree. The tree is already maintained by @codemirror/language,
 * so this is just a cheap O(log n) lookup.
 */
export function getFormatting(state: EditorState): FormattingContext {
  const pos = state.selection.main.head
  const tree = syntaxTree(state)
  const ctx = { ...defaultContext }

  // Walk ancestors from cursor position
  let node = tree.resolveInner(pos)
  while (node) {
    switch (node.name) {
      case "StrongEmphasis":
        ctx.bold = true
        break
      case "Emphasis":
        ctx.italic = true
        break
      case "InlineCode":
        ctx.code = true
        break
      case "Strikethrough":
        ctx.strikethrough = true
        break
      case "Link":
        ctx.link = true
        break
    }
    // ATXHeading1 through ATXHeading6
    if (node.name.startsWith("ATXHeading")) {
      const level = parseInt(node.name.slice(10), 10)
      if (level >= 1 && level <= 6) ctx.heading = level
    }
    if (!node.parent) break
    node = node.parent
  }

  // Line-level checks: bullet list and task list
  const line = state.doc.lineAt(pos)
  const lineText = line.text
  if (/^(\s*)- \[[ x]\] /.test(lineText)) {
    ctx.taskList = true
    ctx.bulletList = true
  } else if (/^(\s*)[-*] /.test(lineText)) {
    ctx.bulletList = true
  }

  return ctx
}

// ---------------------------------------------------------------------------
// Inline formatting toggles
// ---------------------------------------------------------------------------

/**
 * Generic toggle: if selection is wrapped in `marker`, unwrap it;
 * otherwise wrap selection (or insert empty pair with cursor between).
 */
function toggleWrap(view: EditorView, marker: string): boolean {
  const { from, to } = view.state.selection.main
  const doc = view.state.doc

  if (from === to) {
    // No selection — check if cursor is inside an existing wrapped span
    const mLen = marker.length
    const before = doc.sliceString(Math.max(0, from - mLen), from)
    const after = doc.sliceString(to, Math.min(doc.length, to + mLen))
    if (before === marker && after === marker) {
      // Unwrap: remove markers around cursor
      view.dispatch({
        changes: [
          { from: from - mLen, to: from },
          { from: to, to: to + mLen },
        ],
        selection: { anchor: from - mLen },
      })
      return true
    }
    // Insert empty pair: **|**
    const insert = marker + marker
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + mLen },
    })
    return true
  }

  // Has selection — check if already wrapped
  const mLen = marker.length
  const beforeSel = doc.sliceString(Math.max(0, from - mLen), from)
  const afterSel = doc.sliceString(to, Math.min(doc.length, to + mLen))
  if (beforeSel === marker && afterSel === marker) {
    // Unwrap
    view.dispatch({
      changes: [
        { from: from - mLen, to: from },
        { from: to, to: to + mLen },
      ],
      selection: { anchor: from - mLen, head: to - mLen },
    })
    return true
  }

  // Wrap selection
  view.dispatch({
    changes: [
      { from, insert: marker },
      { from: to, insert: marker },
    ],
    selection: { anchor: from + mLen, head: to + mLen },
  })
  return true
}

export function toggleBold(view: EditorView): boolean {
  return toggleWrap(view, "**")
}

export function toggleItalic(view: EditorView): boolean {
  return toggleWrap(view, "*")
}

export function toggleCode(view: EditorView): boolean {
  return toggleWrap(view, "`")
}

export function toggleStrikethrough(view: EditorView): boolean {
  return toggleWrap(view, "~~")
}

// ---------------------------------------------------------------------------
// Line-level toggles
// ---------------------------------------------------------------------------

export function toggleHeading(level: number): Command {
  const prefix = "#".repeat(level) + " "
  return (view: EditorView): boolean => {
    const { from, to } = view.state.selection.main
    const startLine = view.state.doc.lineAt(from)
    const endLine = view.state.doc.lineAt(to)

    const changes: { from: number; to: number; insert?: string }[] = []
    let allMatch = true

    for (let ln = startLine.number; ln <= endLine.number; ln++) {
      const line = view.state.doc.line(ln)
      const headingMatch = /^(#{1,6}) /.exec(line.text)
      if (!headingMatch || headingMatch[1] !== "#".repeat(level)) {
        allMatch = false
        break
      }
    }

    for (let ln = startLine.number; ln <= endLine.number; ln++) {
      const line = view.state.doc.line(ln)
      const headingMatch = /^(#{1,6}) /.exec(line.text)

      if (allMatch) {
        // Remove heading prefix
        changes.push({ from: line.from, to: line.from + headingMatch![0].length })
      } else if (headingMatch) {
        // Replace existing heading prefix
        changes.push({ from: line.from, to: line.from + headingMatch[0].length, insert: prefix })
      } else {
        // Add heading prefix
        changes.push({ from: line.from, to: line.from, insert: prefix })
      }
    }

    view.dispatch({ changes })
    return true
  }
}

export function toggleBulletList(view: EditorView): boolean {
  const { from, to } = view.state.selection.main
  const startLine = view.state.doc.lineAt(from)
  const endLine = view.state.doc.lineAt(to)

  const changes: { from: number; to: number; insert?: string }[] = []
  let allBullet = true

  for (let ln = startLine.number; ln <= endLine.number; ln++) {
    const line = view.state.doc.line(ln)
    if (!/^\s*[-*] /.test(line.text)) {
      allBullet = false
      break
    }
  }

  for (let ln = startLine.number; ln <= endLine.number; ln++) {
    const line = view.state.doc.line(ln)
    if (allBullet) {
      // Remove bullet prefix (and task checkbox if present)
      const taskMatch = /^(\s*)[-*] \[[ x]\] /.exec(line.text)
      if (taskMatch) {
        changes.push({ from: line.from + taskMatch[1].length, to: line.from + taskMatch[0].length })
      } else {
        const match = /^(\s*)[-*] /.exec(line.text)!
        changes.push({ from: line.from + match[1].length, to: line.from + match[0].length })
      }
    } else {
      // Add bullet prefix at first non-whitespace
      const indent = /^(\s*)/.exec(line.text)![0]
      changes.push({ from: line.from + indent.length, to: line.from + indent.length, insert: "- " })
    }
  }

  view.dispatch({ changes })
  return true
}

export function toggleTaskList(view: EditorView): boolean {
  const { from, to } = view.state.selection.main
  const startLine = view.state.doc.lineAt(from)
  const endLine = view.state.doc.lineAt(to)

  const changes: { from: number; to: number; insert?: string }[] = []
  let allTask = true

  for (let ln = startLine.number; ln <= endLine.number; ln++) {
    const line = view.state.doc.line(ln)
    if (!/^\s*- \[[ x]\] /.test(line.text)) {
      allTask = false
      break
    }
  }

  for (let ln = startLine.number; ln <= endLine.number; ln++) {
    const line = view.state.doc.line(ln)
    if (allTask) {
      // Remove task prefix, keep just text
      const match = /^(\s*)- \[[ x]\] /.exec(line.text)!
      changes.push({ from: line.from + match[1].length, to: line.from + match[0].length })
    } else {
      // Already a task line — leave it alone
      if (/^\s*- \[[ x]\] /.test(line.text)) continue

      // Check if it's already a bullet — upgrade to task
      const bulletMatch = /^(\s*)[-*] /.exec(line.text)
      if (bulletMatch) {
        changes.push({
          from: line.from + bulletMatch[1].length,
          to: line.from + bulletMatch[0].length,
          insert: "- [ ] ",
        })
      } else {
        const indent = /^(\s*)/.exec(line.text)![0]
        changes.push({
          from: line.from + indent.length,
          to: line.from + indent.length,
          insert: "- [ ] ",
        })
      }
    }
  }

  view.dispatch({ changes })
  return true
}

// ---------------------------------------------------------------------------
// Link commands
// ---------------------------------------------------------------------------

export function setLink(url: string): Command {
  return (view: EditorView): boolean => {
    const { from, to } = view.state.selection.main
    const selectedText = view.state.doc.sliceString(from, to) || "link"
    const insert = `[${selectedText}](${url})`
    view.dispatch({
      changes: { from, to, insert },
      // Place cursor after the closing paren
      selection: { anchor: from + insert.length },
    })
    return true
  }
}

export function unsetLink(view: EditorView): boolean {
  const pos = view.state.selection.main.head
  const tree = syntaxTree(view.state)
  let node = tree.resolveInner(pos)

  // Walk up to find a Link node
  while (node) {
    if (node.name === "Link") {
      // Extract just the link text (first child text between [ and ])
      const url = node.getChild("URL")
      if (url) {
        // Link structure: [text](url) — extract text between first [ and first ]
        const text = view.state.doc.sliceString(node.from + 1, url.from - 2)
        view.dispatch({
          changes: { from: node.from, to: node.to, insert: text },
          selection: { anchor: node.from + text.length },
        })
        return true
      }
      break
    }
    if (!node.parent) break
    node = node.parent
  }
  return false
}
