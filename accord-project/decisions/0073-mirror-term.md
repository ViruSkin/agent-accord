# 0073. The journal mirror term is enforced

- Status: accepted
- Date: 2026-12-13
- Extends: [0032](0032-storage.md), [0072](0072-storage-release.md)

## Context
A journal mirror receipt names a term `until`, but the storage did not enforce it: the mirror lived forever, the
author's quota was not returned, and a reader did not know until when the mirror could be trusted as live. The author,
for its part, did not extend the mirror: under the storage's contract it should have ended silently after the term.

## Decision
- `storage.mirror { url, until? }`: the requested term; the storage cuts it to its own limit and shows the result in the
  receipt. A repeated request extends it.
- Exactly at `until` there is a one-shot trigger (as with files): the storage stops fetching the journal, erases the
  copy and the sealed copies (the quota goes back), and sends subscribers a last event
  `storage.log.closed { author, reason: "expired" }`. After that — `not_found`. When a storage restarts, it ends expired
  mirrors at once.
- The author extends it itself: `keepMirror` in the core is a one-shot trigger at half of the remaining term (no earlier
  than a day before the end), then a new `storage.mirror` request. The agent and the node turn it on in `useStorage`.
- The reader gets `onEnded` in `subscribeMirroredLog` and goes to the author or another mirror.

## Consequences
- The term in the receipt is an obligation on both sides: the storage keeps the mirror until then and no longer, and the
  author knows when to extend.
- Extension is not polling: one trigger from the contract term, and after the response the next one from the new term.
