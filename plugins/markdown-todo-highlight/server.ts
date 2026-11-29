import type { BbPluginApi } from "@get-bb/plugin-sdk"

// Frontend-only plugin; bb requires a server entry.
export default function markdownTodoHighlight(bb: BbPluginApi) {
  bb.log.info("Markdown TODO Highlight loaded")
}
