import { markdown } from "@codemirror/lang-markdown"
import type { LanguageDescription } from "@codemirror/language"
import { type Extension } from "@codemirror/state"
import { drawSelection, EditorView, keymap } from "@codemirror/view"
import { defaultKeymap, history, historyKeymap, indentMore, indentLess } from "@codemirror/commands"
import { GFM, type MarkdownExtension } from "@lezer/markdown"
import { styling } from "./styling"
import { hideReveal } from "./hide-reveal"
import { orderedListRenumber } from "./ordered-list"
import { linkClick } from "./link-click"
import { taskShortcut } from "./task-shortcut"
import { codeLanguages } from "./languages"
import { mdEditorConfig, type MdEditorConfig } from "./config"
import { codePalette, FG, FONT, SELECTION } from "./theme-vars"

export { wikilinks } from "./extensions/wikilinks"
export { hashtags } from "./extensions/hashtags"
export { highlight } from "./extensions/highlight"
export { mdEditorConfig, defaultOpenLink, type MdEditorConfig } from "./config"
export { codeLanguages } from "./languages"
export { textDocumentSync, applyExternalText, changesToTextEdits, externalSync } from "./doc-sync"
export { diffText, applyChanges, type TextChange } from "./text-diff"
export {
  StringTextDocument,
  applyTextEdits,
  offsetAt,
  positionAt,
  replaceAllEdit,
  type TextDocument,
  type TextEdit,
  type TextDocumentChangeEvent,
  type Position,
  type Range,
} from "./editor-base"

export {
  getFormatting,
  type FormattingContext,
  toggleBold,
  toggleItalic,
  toggleCode,
  toggleStrikethrough,
  toggleHeading,
  toggleBulletList,
  toggleTaskList,
  setLink,
  unsetLink,
} from "./commands"

export interface MarkdownEditorOptions extends MdEditorConfig {
  /** Additional lezer-markdown parser extensions (e.g. wikilinks, hashtags) */
  mdExtensions?: MarkdownExtension[]
  /**
   * Use the dark code palette. Hosts with their own light/dark switch should pass it;
   * omitted = light (or whatever EditorView.darkTheme says).
   */
  dark?: boolean
  /** Fenced-code languages (default: the curated `codeLanguages`). */
  codeLanguages?: readonly LanguageDescription[]
}

/**
 * Layout knobs are CSS custom properties so the host decides how the editor sits in its
 * container: --md-editor-font-size (15px), --md-editor-max-width (none),
 * --md-editor-padding (0). Colours/fonts: see theme-vars.ts.
 */
const baseTheme = EditorView.theme({
  "&": {
    fontSize: "var(--md-editor-font-size, 15px)",
    backgroundColor: "transparent",
    color: FG,
  },
  ".cm-scroller": {
    fontFamily: FONT,
    lineHeight: "1.65",
  },
  ".cm-content": {
    maxWidth: "var(--md-editor-max-width, none)",
    margin: "0 auto",
    padding: "var(--md-editor-padding, 0)",
    caretColor: FG,
  },
  // Block widgets (images, tables) sit flush with the content edge; keep text lines there too.
  ".cm-line:not(.cm-md-fenced-code):not(.cm-md-blockquote)": {
    paddingLeft: "0",
    paddingRight: "0",
  },
  ".cm-cursor, .cm-cursor-primary": {
    borderLeftColor: FG,
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: `${SELECTION} !important`,
  },
  "&.cm-focused": {
    outline: "none",
  },
})

export function markdownEditor(options?: MarkdownEditorOptions): Extension {
  const mdExtensions: MarkdownExtension[] = [GFM, ...(options?.mdExtensions ?? [])]
  const config: MdEditorConfig = {}
  if (options?.onOpenLink) config.onOpenLink = options.onOpenLink
  if (options?.resolveUrl) config.resolveUrl = options.resolveUrl
  return [
    mdEditorConfig.of(config),
    ...(options?.dark !== undefined ? [EditorView.darkTheme.of(options.dark)] : []),
    codePalette,
    baseTheme,
    EditorView.lineWrapping,
    markdown({ extensions: mdExtensions, codeLanguages: [...(options?.codeLanguages ?? codeLanguages)] }),
    styling(),
    hideReveal(),
    orderedListRenumber(),
    taskShortcut(),
    linkClick(),
    history(),
    drawSelection(),
    keymap.of([
      { key: "Tab", run: indentMore },
      { key: "Shift-Tab", run: indentLess },
      ...defaultKeymap,
      ...historyKeymap,
    ]),
  ]
}
