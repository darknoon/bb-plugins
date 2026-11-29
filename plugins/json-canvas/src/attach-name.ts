/** File name for an attachment written next to the canvas: no path parts, no control chars. */
export function attachedFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ""
  const clean = base.replace(/[\u0000-\u001f\u007f:*?"<>|]/g, "-").replace(/^\.+/, "").trim()
  return clean || `attachment-${new Date().toISOString().replace(/[:.]/g, "-")}`
}

/** "photo.png" → "photo-2.png", "photo-3.png", … skipping names in `taken`. */
export function uniqueName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name
  const dot = name.lastIndexOf(".")
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ""
  for (let i = 2; ; i++) {
    const candidate = `${stem}-${i}${ext}`
    if (!taken.has(candidate)) return candidate
  }
}
