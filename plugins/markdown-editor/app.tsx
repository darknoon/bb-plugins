import { useCallback, useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react"
import {
  definePluginApp,
  experimental_useCodeTheme,
  useBbNavigate,
  useRpc,
  type PluginFileOpenerProps,
} from "@get-bb/plugin-sdk/app"
import { EditorView } from "@codemirror/view"
import { MdEditorView, type MdEditorViewHandle } from "./src/md-editor/react"
import { useDocSession } from "./src/doc-session/react"
import type { DocSession, DocSource } from "./src/doc-session"
import type { linkTargetMethods } from "./src/rpc"
import { useSessionDocument } from "./src/session-document"
import { codeThemeVars } from "./src/code-theme"
import { SelectionAddToChat, createSelectionTracker } from "./src/selection-mention/SelectionAddToChat"
import { publishRegistry } from "./src/registry/publish"
import {
  MARKDOWN_EXTENSIONS,
  isExternalUrl,
  isMarkdownPath,
  liveFileTarget,
  resolveAssetUrl,
  resolveLinkPath,
} from "./src/links"

const OPENER_ID = "markdown"

/** Fill the tab and scroll inside CodeMirror. */
const panelTheme = EditorView.theme({
  "&": { height: "100%" },
  ".cm-scroller": { overflow: "auto" },
})

const LAYOUT_VARS = {
  "--md-editor-font-size": "15px",
  "--md-editor-max-width": "48em",
  "--md-editor-padding": "2.5rem 1.5rem 40vh",
} as CSSProperties

function MarkdownFileOpener({ path, source, Original, experimental_lineRange }: PluginFileOpenerProps) {
  const session = useDocSession({ path, source, autosaveMs: 400 })
  const doc = useSessionDocument(session)
  const codeTheme = experimental_useCodeTheme()
  const navigate = useBbNavigate()
  const rpc = useRpc<typeof linkTargetMethods>()
  const editorRef = useRef<MdEditorViewHandle>(null)
  const selectionTracker = useMemo(() => createSelectionTracker(), [])
  const extensions = useMemo(() => [panelTheme, selectionTracker.extension], [selectionTracker])

  const previewBaseUrl = session.previewBaseUrl
  const resolveUrl = useCallback((url: string) => resolveAssetUrl(url, previewBaseUrl), [previewBaseUrl])

  const onOpenLink = useCallback(
    (href: string) => {
      if (isExternalUrl(href)) return navigate.openUrl(href)
      const resolved = resolveLinkPath(path, href, source.kind === "host")
      if (resolved === null) return false
      const open = (target: NonNullable<ReturnType<typeof liveFileTarget>>) =>
        navigate.experimental_openFilePreview({
          target,
          location: null,
          ...(isMarkdownPath(resolved) ? { opener: OPENER_ID } : {}),
        })
      const target = liveFileTarget(source as DocSource, resolved)
      if (target) return open(target)
      void rpc
        .call("linkTarget", { path: resolved, source: source as DocSource })
        .then(remote => remote && open(remote))
        .catch(() => {})
      return true
    },
    [navigate, path, rpc, source],
  )

  // Reveal a requested line range (file links with #L…); a new object means navigate again.
  useEffect(() => {
    const view = editorRef.current?.getView()
    if (!view || !experimental_lineRange) return
    const doc = view.state.doc
    const start = doc.line(Math.min(Math.max(1, experimental_lineRange.startLineNumber), doc.lines))
    const end = doc.line(Math.min(Math.max(1, experimental_lineRange.endLineNumber), doc.lines))
    view.dispatch({
      selection: { anchor: start.from, head: end.to },
      effects: EditorView.scrollIntoView(start.from, { y: "center" }),
    })
  }, [experimental_lineRange, doc])

  const themeVars = useMemo(() => ({ ...LAYOUT_VARS, ...codeThemeVars(codeTheme.theme) }), [codeTheme.theme])

  if (session.status === "error" && doc === null) return <Original />

  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col bg-sidebar text-foreground">
      <Notice session={session} />
      <div className="min-h-0 flex-1" style={themeVars}>
        {doc ? (
          <MdEditorView
            ref={editorRef}
            document={doc}
            className="h-full"
            extensions={extensions}
            onOpenLink={onOpenLink}
            resolveUrl={resolveUrl}
            dark={codeTheme.mode === "dark"}
          />
        ) : (
          <div className="p-6 text-xs text-muted-foreground">Loading…</div>
        )}
      </div>
      {doc ? <SelectionAddToChat tracker={selectionTracker} path={path} source={source as DocSource} /> : null}
    </div>
  )
}

/**
 * Autosave is the normal state, so nothing shows while all is well. Only problems that
 * need attention surface: a conflict to resolve, a failing save, a moved/deleted file.
 */
function Notice({ session }: { session: DocSession }) {
  if (session.saveState === "conflict") {
    return (
      <NoticeRow tone="warning">
        <span className="min-w-0 flex-1">This file changed on disk in the same place you edited.</span>
        <NoticeAction onClick={() => void session.resolveConflict("theirs")}>Use disk version</NoticeAction>
        <NoticeAction onClick={() => void session.resolveConflict("mine")}>Keep mine</NoticeAction>
      </NoticeRow>
    )
  }
  if (session.status === "missing") {
    return (
      <NoticeRow tone="warning">
        <span className="min-w-0 flex-1">This file was moved or deleted. Edits aren't being saved.</span>
        <NoticeAction onClick={() => void session.resolveConflict("mine")}>Save it here again</NoticeAction>
      </NoticeRow>
    )
  }
  if (session.saveState === "error") {
    return (
      <NoticeRow tone="error">
        <span className="min-w-0 flex-1">Couldn't save{session.error ? `: ${session.error}` : ""}. Retrying.</span>
      </NoticeRow>
    )
  }
  if (session.status === "error" && session.error) {
    return <NoticeRow tone="error">{session.error}</NoticeRow>
  }
  return null
}

function NoticeRow({ children, tone }: { children: ReactNode; tone: "warning" | "error" }) {
  return (
    <div
      role="status"
      className={
        "flex shrink-0 items-center gap-4 px-4 py-1.5 text-xs " +
        (tone === "error" ? "bg-destructive/10 text-destructive" : "bg-warning/10 text-foreground")
      }
    >
      {children}
    </div>
  )
}

function NoticeAction({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="shrink-0 cursor-pointer rounded-sm font-medium whitespace-nowrap underline underline-offset-2 hover:opacity-80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
    >
      {children}
    </button>
  )
}

export default definePluginApp(app => {
  // Cross-plugin API (api.d.ts, README "Extending the editor"): published while this plugin's
  // frontend generation is active, withdrawn on disable/reload/uninstall.
  app.contentScripts.register({
    id: "registry",
    mount: () => publishRegistry(),
  })
  app.slots.fileOpener({
    id: OPENER_ID,
    title: "Markdown Editor",
    extensions: [...MARKDOWN_EXTENSIONS],
    component: MarkdownFileOpener,
  })
})
