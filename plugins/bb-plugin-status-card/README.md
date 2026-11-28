# Status Card

Agent-maintained work lanes above a BB thread's composer: tasks, PRs, run links,
spend and decisions. Decision details open the native right-side panel. Tasks
link to their owning chat. Approve posts approval and a request to recheck head and CI, then merge, in the
current chat. The agent executes the merge; the button does not call GitHub directly. Decision choices post directly to the card’s original chat. More info and other
row actions draft requests. Historical
examples simulate other choices; Approve remains an explicit real action.

Each plugin in this repository owns its package manifest and committed npm
lockfile. Install development dependencies with `npm ci`, then run:

```sh
npm run typecheck
npm test
bb plugin build .
```

Install from this directory with `bb plugin install .`; after changes, build and
`bb plugin reload status-card`. Saved cards are preserved across reloads.
The SQLite, cron-parser and Hono development dependencies are imported by the
SDK's test harness; they are not services added by this plugin.

`bb status-card show --json` reads this thread's card; `hide` removes it.
`examples` replaces it with the five sourced historical review snapshots.
No card appears in other threads until their agent publishes one.

`node build-preview.mjs [output.html]` builds the standalone design preview.
The card has a fixed 144px scrollable list with all lane items accessible.
Keep titles and activity concise; scrolling is not a reason to retain filler. Per-item dismissal remains a
proposed design, not an implemented feature.

Routine updates use `status_card_update`, not full-card publishing. Read once
with `status_card_read` (or `bb status-card show --json`), then send only changed
entries:

```json
{
  "snapshotId": "live",
  "items": [{"id": "pr-467", "expectedVersion": "<versions.live.items.pr-467>", "value": "<full updated item>"}]
}
```

`items`, `decisions`, and `lanes` all accept `{id, expectedVersion, value}`.
Use a null version to create, a null value to remove. Omitted entries are
untouched; lane summaries are updated through the lane entry. Success returns
new versions for edited entries. Conflicts apply none of the batch and return
the current conflicting entries and versions so the agent can reconcile and
retry without rereading the whole card. Snapshot time advances when supplied
evidence is newer. Full publish remains available for creation and deliberate
replacement, with the existing card revision check.

Approval clicks are stored independently and do not change content versions.
They survive agent updates and replacements for the same snapshot/item/PR URL.
Existing recorded approvals are retained when old cards are first edited.
Clearing the card clears its approvals. Other threads' content is never changed
by installing or reloading the plugin.
