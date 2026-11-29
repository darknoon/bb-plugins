/**
 * Public types of the cross-plugin registry. `npm run api-types` bundles this file (with the
 * CodeMirror/lezer declarations it references inlined) into the self-contained `api.d.ts` that
 * other plugins copy. Keep it free of anything consumers shouldn't depend on.
 */
import type * as cmState from "@codemirror/state"
import type * as cmView from "@codemirror/view"
import type * as cmLanguage from "@codemirror/language"
import type * as cmCommands from "@codemirror/commands"
import type * as lezerHighlight from "@lezer/highlight"
import type * as lezerMarkdown from "@lezer/markdown"
import type * as lezerCommon from "@lezer/common"
import type { MdEditorViewHandle, MdEditorViewProps } from "../md-editor/react/MdEditorView"
import type { NamedExoticComponent, RefAttributes } from "react"

export type { MdEditorViewHandle, MdEditorViewProps }
export type {
  TextDocument,
  TextDocumentChangeEvent,
  TextEdit,
  Position,
  Range,
} from "../md-editor/editor-base"
export type { Event, Disposable } from "../md-editor/emitter"

/** `Symbol.for` key of the registry on `globalThis`. A breaking change gets a new key (`.v2`). */
export type MarkdownEditorRegistryKey = "darknoon.markdown-editor.v1"

/**
 * The Markdown Editor plugin's own CodeMirror and lezer modules. Build extensions from these,
 * never from a bundled copy: CodeMirror checks identity (`instanceof`, facets, state fields),
 * so a second copy of `@codemirror/state` silently breaks.
 */
export interface MarkdownEditorCodeMirror {
  state: typeof cmState
  view: typeof cmView
  language: typeof cmLanguage
  commands: typeof cmCommands
  lezerHighlight: typeof lezerHighlight
  lezerMarkdown: typeof lezerMarkdown
  lezerCommon: typeof lezerCommon
}

export interface RegisterExtensionOptions {
  /**
   * Stable id. Registering again with the same id replaces the earlier extension, so a plugin
   * that re-runs its setup (reload) doesn't stack duplicates. Prefix it with your plugin id.
   */
  id?: string
}

export interface ExtensionRegistration {
  /** Remove the extension from every open and future editor. Idempotent. */
  dispose(): void
}

export interface MarkdownEditorApi {
  readonly version: 1
  readonly cm: MarkdownEditorCodeMirror
  /**
   * Add a CodeMirror extension to every Markdown Editor instance: `.md` tabs, canvas text
   * cards, and any other `MdEditorView`. Open editors are reconfigured in place (no remount).
   * `factory` runs once, immediately; if it throws, the error is logged and nothing is added.
   */
  registerExtension(
    factory: (cm: MarkdownEditorCodeMirror) => cmState.Extension,
    options?: RegisterExtensionOptions,
  ): ExtensionRegistration
  /** The editor component, for plugins that embed markdown editing (e.g. canvas text cards). */
  readonly MdEditorView: NamedExoticComponent<MdEditorViewProps & RefAttributes<MdEditorViewHandle>>
}

/**
 * What lives at `globalThis[Symbol.for("darknoon.markdown-editor.v1")]`. Either side may create
 * it, so a consumer that loads first creates `{ pending: [], subscribers: new Set() }` and the
 * Markdown Editor adopts it when it activates.
 */
export interface MarkdownEditorRegistry {
  /** Present while the Markdown Editor plugin is active in this window. */
  api?: MarkdownEditorApi
  /** One-shot callbacks; drained (called with the api) the next time it's published. */
  pending: Array<(api: MarkdownEditorApi) => void>
  /**
   * Persistent listeners: called with the api each time it's published and with `undefined`
   * when it's withdrawn (plugin disabled, reloaded, or uninstalled). Not called for the current
   * state when added; read `api` yourself.
   */
  subscribers?: Set<(api: MarkdownEditorApi | undefined) => void>
}
