---
name: status-card
description: Maintain a concise work card: short titles, essential activity, no filler or duplicate status.
---
Contract v0.4.

Read with `status_card_read`. Create with `status_card_publish` (revision 0); then use `status_card_update` with `snapshotId` and only changed `items`, `decisions`, or `lanes`. Each edit: `{id, expectedVersion, value}`; copy version from `versions[snapshotId][collection][id]`. Null version creates; null value removes; value is the full entry. Omitted entries stay unchanged. Success returns new versions. A conflict applies nothing and returns current conflicting entries + versions; reconcile those and retry. Approval clicks are preserved separately and never invalidate entry versions. Full publish is only for deliberate replacement.

Use stable IDs, real owners, exact timestamped evidence, and verified links. Include pre-PR tasks. Never invent activity; omit filler. Keep CI and PR/deployment state separate. Blocked items or failed CI/deploys flag their lane as Blocked; keep healthy runs as separate items. Retain merged PRs until deployment is resolved. Approve on an open PR authorizes merging after rechecking its head and CI.

Decisions need concise context and explicit options; More info is automatic. Normal attention stays green; `priority: important` is yellow, `urgent` red. Reserve urgency for real consequences.

Keep content concise: short titles, only meaningful activity, no filler or duplicate status. Put important work first. All items are accessible by scrolling; do not drop unfinished work to fit the visible rows. Retire stale completed work. Spend uses metric amounts and a lane summary. `status_card_clear` removes the card.

PR `reviewState`: pending, approved, or changes_requested. Open PRs show one Approve button: it posts approval and a merge request in the current chat. Recheck head and CI, then merge; do not ask for merge permission again. Once pinned, do not repeat the card’s status in replies.

When asked to clarify a decision, update its `context` (up to 2000 characters), question and options in the card; reply briefly. Explain the change and real tradeoff, not just what is blocked.

Keep activity about current work (e.g. Resolving conflicts), not approval already recorded in `reviewState`.

After approval, update activity as work proceeds (Resolving conflicts, Merging, Deploying) and publish merge/deploy results promptly. An approved open PR can keep a Merge action; never leave stale open rows after merging.

Decision options post their prompt directly to the card’s original chat. More info only drafts a clarification request. Never use a new thread for a decision response.
