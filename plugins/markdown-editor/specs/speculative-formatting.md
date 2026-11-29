# Speculative Formatting

Provisional styling for unclosed markup while the user is typing.

## Problem

Lezer-markdown only emits formatting nodes (`StrongEmphasis`, `Emphasis`, etc.) when both opening and closing markers are present. Typing `**o` (before the closing `**`) produces plain text — no styling.

Obsidian renders `**o` as bold immediately, before the closing marker exists.
