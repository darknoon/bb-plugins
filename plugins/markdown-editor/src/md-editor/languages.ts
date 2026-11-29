import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language"

/**
 * Fenced-code languages: a curated subset of @codemirror/language-data.
 *
 * The full language-data set adds ~1.1 MB (minified) because bb's plugin bundler (0.50)
 * emits a single app.js — its ~100 dynamic imports are inlined rather than split into
 * chunks. These cover what shows up in notes and READMEs; JavaScript/TypeScript, CSS and
 * HTML are free because @codemirror/lang-markdown already bundles them for HTML blocks;
 * Rust/Go/SQL use the much smaller legacy stream modes (~5 KB each vs 30-80 KB).
 * Hosts can pass their own list via `markdownEditor({ codeLanguages })`.
 */

function legacy(parser: StreamParser<unknown>) {
  return new LanguageSupport(StreamLanguage.define(parser))
}

export const codeLanguages: LanguageDescription[] = [
  LanguageDescription.of({
    name: "JavaScript",
    alias: ["ecmascript", "js", "node"],
    extensions: ["js", "mjs", "cjs"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript()),
  }),
  LanguageDescription.of({
    name: "TypeScript",
    alias: ["ts"],
    extensions: ["ts", "mts", "cts"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript({ typescript: true })),
  }),
  LanguageDescription.of({
    name: "JSX",
    extensions: ["jsx"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript({ jsx: true })),
  }),
  LanguageDescription.of({
    name: "TSX",
    extensions: ["tsx"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript({ jsx: true, typescript: true })),
  }),
  LanguageDescription.of({
    name: "JSON",
    alias: ["json5", "jsonc"],
    extensions: ["json", "map"],
    load: () => import("@codemirror/lang-json").then(m => m.json()),
  }),
  LanguageDescription.of({
    name: "CSS",
    extensions: ["css"],
    load: () => import("@codemirror/lang-css").then(m => m.css()),
  }),
  LanguageDescription.of({
    name: "HTML",
    alias: ["xhtml"],
    extensions: ["html", "htm"],
    load: () => import("@codemirror/lang-html").then(m => m.html()),
  }),
  LanguageDescription.of({
    name: "Python",
    alias: ["py"],
    extensions: ["py", "pyi"],
    load: () => import("@codemirror/lang-python").then(m => m.python()),
  }),
  LanguageDescription.of({
    name: "Rust",
    alias: ["rs"],
    extensions: ["rs"],
    load: () => import("@codemirror/legacy-modes/mode/rust").then(m => legacy(m.rust)),
  }),
  LanguageDescription.of({
    name: "Go",
    alias: ["golang"],
    extensions: ["go"],
    load: () => import("@codemirror/legacy-modes/mode/go").then(m => legacy(m.go)),
  }),
  LanguageDescription.of({
    name: "YAML",
    alias: ["yml"],
    extensions: ["yaml", "yml"],
    load: () => import("@codemirror/lang-yaml").then(m => m.yaml()),
  }),
  LanguageDescription.of({
    name: "SQL",
    extensions: ["sql"],
    load: () => import("@codemirror/legacy-modes/mode/sql").then(m => legacy(m.standardSQL)),
  }),
  LanguageDescription.of({
    name: "Shell",
    alias: ["bash", "sh", "zsh", "console", "shell-session"],
    extensions: ["sh", "ksh", "bash", "zsh"],
    load: () => import("@codemirror/legacy-modes/mode/shell").then(m => legacy(m.shell)),
  }),
  LanguageDescription.of({
    name: "Swift",
    extensions: ["swift"],
    load: () => import("@codemirror/legacy-modes/mode/swift").then(m => legacy(m.swift)),
  }),
  LanguageDescription.of({
    name: "TOML",
    extensions: ["toml"],
    load: () => import("@codemirror/legacy-modes/mode/toml").then(m => legacy(m.toml)),
  }),
  LanguageDescription.of({
    name: "Diff",
    alias: ["patch"],
    extensions: ["diff", "patch"],
    load: () => import("@codemirror/legacy-modes/mode/diff").then(m => legacy(m.diff)),
  }),
]
