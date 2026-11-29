import { useEffect, useRef, useState } from "react"
import { StringTextDocument } from "./md-editor"
import type { DocSession } from "./doc-session"

/**
 * A TextDocument bound to a DocSession: editor edits flow into session.setText (autosave),
 * external changes the session merged in flow back as document changes (which the editor
 * applies as minimal, history-free diffs).
 */
export function bindSessionDocument(session: Pick<DocSession, "setText" | "onExternalChange">, initial: string) {
  const doc = new StringTextDocument(initial)
  let applyingExternal = false
  const sub = doc.onDidChange(() => {
    if (!applyingExternal) session.setText(doc.content)
  })
  const unsubscribe = session.onExternalChange(({ next }) => {
    applyingExternal = true
    try {
      doc.replaceContent(next)
    } finally {
      applyingExternal = false
    }
  })
  return {
    doc,
    dispose() {
      sub.dispose()
      unsubscribe()
      doc.dispose()
    },
  }
}

/** The session's document once it has loaded (null while loading). */
export function useSessionDocument(session: DocSession): StringTextDocument | null {
  // Latch: once loaded, a later "missing"/"error" keeps the same document (and undo history).
  const loadedRef = useRef(false)
  if (session.status === "ready") loadedRef.current = true
  const ready = loadedRef.current
  const [doc, setDoc] = useState<StringTextDocument | null>(null)
  const { onExternalChange, setText } = session
  useEffect(() => {
    if (!ready) return
    const bound = bindSessionDocument({ setText, onExternalChange }, session.text)
    setDoc(bound.doc)
    return () => {
      bound.dispose()
      setDoc(null)
    }
    // Rebind only when the session itself changes (new file), not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, onExternalChange, setText])
  return doc
}
