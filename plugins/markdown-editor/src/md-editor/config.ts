import { Facet } from "@codemirror/state"

export interface MdEditorConfig {
  /**
   * A rendered link (markdown link, wikilink target, or bare URL) was clicked. Return true
   * if handled. Wikilink targets arrive as-is (e.g. "Some Note"); relative links as written.
   */
  onOpenLink?: (href: string, event: MouseEvent) => boolean | void
  /** Map an image/embed URL as written in the document to one the browser can load. */
  resolveUrl?: (url: string) => string
}

export const mdEditorConfig = Facet.define<MdEditorConfig, Required<MdEditorConfig>>({
  combine(values) {
    let onOpenLink: MdEditorConfig["onOpenLink"]
    let resolveUrl: MdEditorConfig["resolveUrl"]
    for (const v of values) {
      onOpenLink ??= v.onOpenLink
      resolveUrl ??= v.resolveUrl
    }
    return {
      onOpenLink: onOpenLink ?? defaultOpenLink,
      resolveUrl: resolveUrl ?? (url => url),
    }
  },
})

/** Only open absolute web URLs by default; anything else needs a host-provided handler. */
export function defaultOpenLink(href: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false
  window.open(href, "_blank", "noopener")
  return true
}
