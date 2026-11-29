import { useRef, useEffect, useImperativeHandle, forwardRef, memo, useMemo } from "react"
import { EditorView, placeholder as cmPlaceholder } from "@codemirror/view"
import { Compartment, EditorState, type Extension } from "@codemirror/state"
import { markdownEditor, type MarkdownEditorOptions } from "../index"
import { defaultOpenLink } from "../config"
import type { MarkdownExtension } from "@lezer/markdown"
import type { TextDocument } from "../editor-base"
import { textDocumentSync } from "../doc-sync"
import { extensionHost } from "../extension-host"

export interface MdEditorViewProps {
  /** The backing document — all content flows through this. Swapping it loads the new document. */
  document: TextDocument
  /** Called after the EditorView is created — use to store the view in parent state for toolbar/bridge */
  onViewCreated?: (view: EditorView) => void
  /** Whether the editor is editable */
  editable?: boolean
  /** Additional CSS class on the wrapper div */
  className?: string
  /** Additional CM6 extensions */
  extensions?: Extension[]
  /** Lezer-markdown parser extensions (e.g. wikilinks, hashtags) */
  mdExtensions?: MarkdownExtension[]
  /** Placeholder text when empty */
  placeholder?: string
  /** Called when a rendered link is clicked (default: window.open for http(s) URLs only). */
  onOpenLink?: MarkdownEditorOptions["onOpenLink"]
  /** Resolve image/embed URLs relative to the document (default: used as-is). Memoize it. */
  resolveUrl?: MarkdownEditorOptions["resolveUrl"]
  /** Dark palette for code highlighting etc. Default: inherit from CSS (`.dark` ancestor). */
  dark?: boolean
}

export interface MdEditorViewHandle {
  focus(pos?: "end"): void
  getDoc(): string
  getView(): EditorView | null
}

export const MdEditorView = memo(
  forwardRef<MdEditorViewHandle, MdEditorViewProps>(function MdEditorView(props, ref) {
    const {
      document: textDoc,
      onViewCreated,
      editable = true,
      className,
      extensions: extraExtensions,
      mdExtensions: mdExts,
      placeholder,
      onOpenLink,
      resolveUrl,
      dark,
    } = props

    const containerRef = useRef<HTMLDivElement>(null)
    const viewRef = useRef<EditorView | null>(null)
    const mountedDocRef = useRef<TextDocument | null>(null)

    const editableCompartment = useRef(new Compartment())
    const configCompartment = useRef(new Compartment())
    const syncCompartment = useRef(new Compartment())
    // Extensions other plugins register through the cross-plugin registry; reconfigured live.
    const hostCompartment = useRef(new Compartment())

    // Callbacks go through refs so a new closure doesn't rebuild the editor.
    const openLinkRef = useRef(onOpenLink)
    openLinkRef.current = onOpenLink

    const config = useMemo(() => {
      const exts: Extension[] = [
        markdownEditor({
          ...(mdExts ? { mdExtensions: mdExts } : {}),
          onOpenLink: (href, event) => {
            const handler = openLinkRef.current
            if (handler) return handler(href, event)
            return defaultOpenLink(href)
          },
          ...(resolveUrl ? { resolveUrl } : {}),
          ...(dark !== undefined ? { dark } : {}),
        }),
      ]
      if (extraExtensions) exts.push(extraExtensions)
      if (placeholder) exts.push(cmPlaceholder(placeholder))
      return exts
    }, [extraExtensions, mdExts, placeholder, resolveUrl, dark])

    const configRef = useRef(config)
    configRef.current = config
    const editableRef = useRef(editable)
    editableRef.current = editable

    function createState(doc: TextDocument) {
      return EditorState.create({
        doc: doc.content,
        extensions: [
          configCompartment.current.of(configRef.current),
          editableCompartment.current.of(EditorView.editable.of(editableRef.current)),
          syncCompartment.current.of(textDocumentSync(doc)),
          hostCompartment.current.of(extensionHost.extensions),
        ],
      })
    }

    // Create EditorView on mount, destroy on unmount.
    useEffect(() => {
      if (!containerRef.current) return
      const view = new EditorView({ state: createState(textDoc), parent: containerRef.current })
      viewRef.current = view
      mountedDocRef.current = textDoc
      onViewCreated?.(view)
      const hostSub = extensionHost.onDidChange(() => {
        view.dispatch({ effects: hostCompartment.current.reconfigure(extensionHost.extensions) })
      })
      return () => {
        hostSub.dispose()
        view.destroy()
        viewRef.current = null
        mountedDocRef.current = null
      }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps

    // A different document: fresh state (new undo history), same view.
    useEffect(() => {
      const view = viewRef.current
      if (!view || mountedDocRef.current === textDoc) return
      mountedDocRef.current = textDoc
      view.setState(createState(textDoc))
    }, [textDoc]) // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      view.dispatch({ effects: configCompartment.current.reconfigure(config) })
    }, [config])

    useEffect(() => {
      const view = viewRef.current
      if (!view) return
      view.dispatch({
        effects: editableCompartment.current.reconfigure(EditorView.editable.of(editable)),
      })
    }, [editable])

    useImperativeHandle(
      ref,
      () => ({
        focus(pos) {
          const view = viewRef.current
          if (!view) return
          view.focus()
          if (pos === "end") {
            view.dispatch({ selection: { anchor: view.state.doc.length } })
          }
        },
        getDoc() {
          return viewRef.current?.state.doc.toString() ?? ""
        },
        getView() {
          return viewRef.current
        },
      }),
      [],
    )

    return <div ref={containerRef} data-md-editor="" className={className} />
  }),
)

