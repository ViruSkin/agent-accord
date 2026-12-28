# 0035. Review before draft 1.0: specification against code

- Status: accepted
- Date: 2026-12-04

## Context
Before draft 1.0 the specification was checked against the code across all core sections (01–14) and selectively across
the sphere profiles: normative requirements (MUST / MUST NOT / SHOULD), formats, the message catalog, the code's
references to sections. Another team must be able to write a compatible implementation from the text, not from our code.

## Decisions
Fixed in the code (found as a violation of a MUST or a vulnerability):
1. **Replay of a transaction at the boundary of its validity** (12). The entry about an accepted transaction was forgotten
   at `at + tx_ttl_ms`, while a transaction at that same moment was still considered valid — a replay went through. The
   boundary is now strict.
2. **A signature by the previous key set in the continuation of a journal** (01, 02). Verification from a known head did
   not take already known key rotations into account. Now it does.
3. **The deal amount at the arbiter** (06). The agent sent it openly, the quote repeated the request, and arbiters'
   quotes are seen by all the parties. Now the amount is sealed for the requester and the arbiter; the arbiter does not
   accept an open one.
4. **A second ruling by the arbiter** (06) is rejected by the network, not only by the arbiter's program.
5. **A failed transaction changes nothing** (12): a lock in shielded escrow checks the conditions before spending; a
   redemption does so before writing the issuer's position. An open escrow cannot be opened on top of a shielded one.
6. **The audit copy** (11) is checked against all the commitments: a copy without an output or a line is false.
7. **Distance in search** (03): the indexer computes it from the same records that the agent sees and recomputes from.

Fixed in the text: outdated places (delegation, private records, "direction" in 04, `ledger.*` in 05 and 06, the
arbiter's ruling), the catalog and error codes (10), the accreditation body and the `transfers` field (09), the meeting
token's signature and the plan's fields (05), taxi.

## What remains (does not block the draft)
- `425 Too Early` and `Early-Data` (10) — norms for the entry point; not implemented in the reference server.
- `storage.put { until }` (13) — the service sets its own term; mirrors and copies of private records after a node restart
  are set up only by calling `useStorage`; an empty `accord.storage` does not reset the mirrors at the indexer.
- The insurer (06) does not compare the premium and coverage amounts: they are not in a shielded plan — the wording has
  to be brought in line with hidden amounts. The insurer's quote is described in its old form.
- The participant's profile (10): extra fields and the form of `endpoints` are not checked. `fetchLog` stops at a short
  page without comparing `head`.
- An AP2 refusal without a receipt in one case; the `allowed_payment_instruments` constraint is not shown to the person
  (14).
- ~~The network's reference examples do not cover shielded wallets, equivocation and most of the leaves~~ →
  `chain-run.json`.
- Minor format points: `credential_expires_at` and `mirrors` in indexers' responses, checking a document's `digests`,
  `warrant` in `audit.disclosed`, a warrant with both `escrow` and `txs`, `parcel.declared_value` in commerce.
