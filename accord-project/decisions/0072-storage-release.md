# 0072. The owner's release of storage, and the owner in proof verification

- Status: accepted
- Date: 2026-12-13
- Extends: [0056](0056-proof-of-storage.md), [0058](0058-storage-contract.md), [0070](0070-revision-1-0.md)

## Context
Revision 0070 moved the storage to keeping files per (owner, file) pair. Ending one's own storage early was possible
only with a method of the storage library: the protocol had no message for it, and the owner could not release it
themselves. Without a signed release, in a dispute over a storage contract the storage has nothing to explain why it
stopped proving storage after the release.

The core's check of a proof of storage (`possessionErrors`) did not compare `owner`. A proof made for another owner of
the same file passed the check if it was called without a separate comparison.

## Decision
- The message `storage.release { blob }` from the owner → `storage.released`: the storage's receipt with
  `released: true` and `until` = `at`. Only the sender's storage ends, and the quota is returned at once; other owners'
  storage remains. If there is no such storage — `not_found`.
- The storage keeps the owner's signed request: in a dispute it proves that proof deadlines after the release are not
  its omission.
- `possessionErrors` requires `owner` and rejects a proof for another owner. The core has a client, `releaseBlob`.

## Consequences
- The owner ends storage themselves and gets signed confirmation that the storage's obligations are over.
- All calls that check a proof now name the owner; the comparison cannot be forgotten.
