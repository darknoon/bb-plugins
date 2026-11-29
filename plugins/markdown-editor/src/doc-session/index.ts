// CANONICAL COPY: plugins/markdown-editor/src/doc-session. Other plugins (json-canvas) keep a
// verbatim copy of this folder so each plugin installs standalone from git; json-canvas's
// doc-session-copy test fails when its copy drifts. Edit here, then copy the folder over.
export type * from "./contract"
export { textMerge, diffTokens, splitLines, type Hunk } from "./merge"
export { DocSessionController, isMissingError, type DocSessionIO, type DocSessionSnapshot } from "./session"
export { docTag } from "./tags"
