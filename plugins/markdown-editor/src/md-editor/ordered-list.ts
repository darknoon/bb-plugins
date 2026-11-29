import { syntaxTree } from "@codemirror/language"
import { Annotation, Transaction, type Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"

/**
 * Auto-renumber ordered list items so the source always has correct sequential
 * numbers. Each `OrderedList` node in the Lezer tree is renumbered independently.
 * The first item's number is preserved as the start value.
 */

interface ListItemInfo {
  /** Absolute offset of the number's first digit */
  from: number
  /** Absolute offset just after the marker (the digit(s) + "." or ")") */
  to: number
  /** The current number text (e.g. "1") */
  currentNumber: string
  /** The marker suffix ("." or ")") */
  suffix: string
}

/**
 * Collect all ordered list items within a single OrderedList node.
 * Returns null if the node isn't an OrderedList.
 */
function collectListItems(
  doc: { sliceString(from: number, to: number): string },
  node: { name: string; from: number; to: number; node: any },
): ListItemInfo[] | null {
  if (node.name !== "OrderedList") return null

  const items: ListItemInfo[] = []
  let child = node.node.firstChild
  while (child) {
    if (child.name === "ListItem") {
      const mark = child.getChild("ListMark")
      if (mark) {
        const text = doc.sliceString(mark.from, mark.to)
        // Ordered markers match /^(\d+)([.)]) $/
        const match = text.match(/^(\d+)([.)])$/)
        if (match) {
          items.push({
            from: mark.from,
            to: mark.to,
            currentNumber: match[1],
            suffix: match[2],
          })
        }
      }
    }
    child = child.nextSibling
  }
  return items
}

/**
 * Build the changes needed to renumber a list's items sequentially
 * starting from the first item's number.
 */
function renumberChanges(items: ListItemInfo[]): { from: number; to: number; insert: string }[] {
  if (items.length === 0) return []

  const startNum = parseInt(items[0].currentNumber, 10)
  const suffix = items[0].suffix
  const changes: { from: number; to: number; insert: string }[] = []

  for (let i = 0; i < items.length; i++) {
    const expected = String(startNum + i)
    const item = items[i]
    if (item.currentNumber !== expected || item.suffix !== suffix) {
      changes.push({
        from: item.from,
        to: item.to,
        insert: expected + suffix,
      })
    }
  }
  return changes
}

/**
 * Scan the syntax tree for all OrderedList nodes and return the combined
 * set of changes needed to fix numbering across the whole document.
 */
function computeRenumberChanges(view: EditorView): { from: number; to: number; insert: string }[] {
  const tree = syntaxTree(view.state)
  const doc = view.state.doc
  const allChanges: { from: number; to: number; insert: string }[] = []

  tree.iterate({
    enter(node) {
      if (node.name === "OrderedList") {
        const items = collectListItems(doc, node)
        if (items) {
          allChanges.push(...renumberChanges(items))
        }
        // Don't return false — need to descend to find nested OrderedLists
      }
    },
  })

  return allChanges
}

/**
 * Extension that auto-renumbers ordered lists on every document change.
 * Uses `updateListener` with `addToHistory: false` so renumbering changes
 * don't create their own undo entry — undo reverts the user's edit, then
 * the listener re-renumbers to match, giving correct single-step undo.
 */
const isRenumber = Annotation.define<boolean>()

export function orderedListRenumber(): Extension {
  return EditorView.updateListener.of(update => {
    if (!update.docChanged) return

    // Don't re-renumber our own changes
    for (const tr of update.transactions) {
      if (tr.annotation(isRenumber)) return
    }

    const changes = computeRenumberChanges(update.view)
    if (changes.length === 0) return

    update.view.dispatch({
      changes,
      annotations: [isRenumber.of(true), Transaction.addToHistory.of(false)],
    })
  })
}
