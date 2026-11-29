# Link Click

Click-to-follow behavior for links in the editor.

## Design intent

Links should behave like links — clicking them navigates. But since this is an editor, there needs to be an escape hatch to place the cursor inside link text for editing.

## Interaction model

| Action                                 | Result                                         |
| -------------------------------------- | ---------------------------------------------- |
| Plain click on link text               | Open URL in new tab                            |
| Cmd-click (Mac) / Ctrl-click (Windows) | Place cursor inside link text for editing      |
| Click when cursor already inside link  | Edit (no navigation) — user is already editing |
| Click on empty space near link         | Place cursor — no navigation                   |

This matches Obsidian's model. The rationale: in a writing-focused editor, "follow link" is the more common intent when clicking rendered link text. Editing link text is less frequent and worth a modifier key.

## Supported link types

| Markdown            | Syntax node | URL source                  |
| ------------------- | ----------- | --------------------------- |
| `[text](url)`       | `Link`      | `URL` child node            |
| `[[target]]`        | `WikiLink`  | `WikiLinkTarget` child node |
| `[[target\|alias]]` | `WikiLink`  | `WikiLinkTarget` child node |

Node names come from [@lezer/markdown](https://github.com/lezer-parser/markdown) (core + GFM extension) and our custom parser extensions in `src/extensions/`. The dev playground (`bun run dev`) has a live AST panel for exploring the tree.

## Key constraint: zero-width hidden markup

When the cursor is away from a link, the `[`, `](url)`, and `)` markers are hidden (zero visual width). This means the visible "Link text" may be the only rendered content on its line. Clicks on empty space to the right must NOT trigger navigation — only clicks directly on the visible link text should.
