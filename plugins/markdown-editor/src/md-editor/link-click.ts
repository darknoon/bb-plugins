import { syntaxTree } from "@codemirror/language"
import { type Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { mdEditorConfig } from "./config"

/**
 * Click-to-follow links extension.
 *
 * - Plain click on rendered link text → the host's `onOpenLink` (default: open http(s) URLs
 *   in a new tab; other links do nothing without a handler)
 * - Cmd-click (Mac) / Ctrl-click (Windows) → place cursor inside link text
 *
 * Uses the DOM to detect clicks on link elements (`.cm-md-link`), then walks
 * the syntax tree to extract the URL. This avoids the zero-width hidden markup
 * problem where posAtCoords maps empty space into link nodes.
 */

/** Extract the URL from a Link, WikiLink, or bare autolink URL node at the given position */
function getUrlAtPos(view: EditorView, pos: number): string | null {
  const tree = syntaxTree(view.state)
  const doc = view.state.doc
  let url: string | null = null

  tree.iterate({
    from: pos,
    to: pos,
    enter(node) {
      if (node.name === "Link") {
        const urlNode = node.node.getChild("URL")
        if (urlNode) url = doc.sliceString(urlNode.from, urlNode.to)
        return false
      }
      if (node.name === "WikiLink") {
        const target = node.node.getChild("WikiLinkTarget")
        if (target) url = doc.sliceString(target.from, target.to)
        return false
      }
      if (node.name === "URL" && node.node.parent?.name !== "Link") {
        url = doc.sliceString(node.from, node.to)
        return false
      }
    },
  })

  return url
}

export function linkClick(): Extension {
  return EditorView.domEventHandlers({
    mousedown(event, view) {
      // Cmd-click (Mac) / Ctrl-click (Windows) = edit mode, let CM handle it
      if (event.metaKey || event.ctrlKey) return false

      // Only handle plain left-click
      if (event.button !== 0 || event.shiftKey || event.altKey) return false

      // Check if click target is a rendered link or bare URL element
      const target = event.target as HTMLElement
      if (!target.closest?.(".cm-md-link") && !target.closest?.(".cm-md-autolink")) return false

      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos === null) return false

      const url = getUrlAtPos(view, pos)
      if (!url) return false

      // Don't follow if cursor is already inside the link (user is editing,
      // markup is revealed, so .cm-md-link class comes from HighlightStyle not
      // from rendered mode — still check to avoid surprise navigation)
      const tree = syntaxTree(view.state)
      let linkFrom = 0
      let linkTo = 0
      tree.iterate({
        from: pos,
        to: pos,
        enter(node) {
          if (node.name === "Link" || node.name === "WikiLink") {
            linkFrom = node.from
            linkTo = node.to
            return false
          }
        },
      })
      for (const range of view.state.selection.ranges) {
        if (range.from >= linkFrom && range.to <= linkTo) return false
      }

      event.preventDefault()
      view.state.facet(mdEditorConfig).onOpenLink(url, event)
      return true
    },
  })
}
