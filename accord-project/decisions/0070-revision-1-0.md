# 0070. Revision before draft 1.0: specification and code reconciled

- Status: accepted
- Date: 2026-12-10
- Extends: [0035](0035-spec-code-review.md)

## Context
ADRs 0036–0069 were added after the ADR 0035 revision. Before draft 1.0 the specification was checked against the code
again, section by section. About 90 discrepancies were found. Some of them are holes in money and signatures: the code
did not do what the text requires, or the text was silent where a fraudster will find a window. The rest is outdated
text and omissions in the catalogues.

## Decision
Every discrepancy was closed deliberately: the code, the text or both were corrected.

**Money.**
1. The network does not accept an arbiter's ruling without an amount field. Previously "no field" meant "the whole line"
   (05, 12).
2. Open escrow: a meeting is checked as in a shielded one; facts after closing are not accepted. The arbiter's fee
   (`from_deposits`) comes only from deposits, the losers' first; it does not touch the payer's lock (05).
3. The deposit of a role that secures its own payout (the insurer's coverage) does not go towards the arbiter's fee and
   is not withheld by a ruling (05).
4. The network does not check a shielded escrow against the agreement: it does not see it. So each party checks: it does
   not recognise or perform a deal with a different plan or keys. Only the deal's participants know its number, so only
   a participant can take it first; the honest party negotiates again (05, 12).
5. A quote goes into one agreement; repeating an offer does not reset a concluded deal (04).
6. Redemption is at an issuer of that currency; a stake's `purpose` is a string (12).
7. Insurer: the arbiter is one of its trusted ones, the premium is mandatory and non-cancellable, the arbiter's fee
   comes from the parties' deposits; coverage is put in after the premium and the deposit for the arbiter (06).

**Signatures and keys.**
8. **Key rotations are in the network state.** A node checked signatures by the rotations it had seen itself, and two
   nodes could accept the same transaction differently. Now the network learns of a rotation from a signature by the new
   set and keeps it in the `key_rotation` leaf. After that, transactions, votes and block proposals by the previous set
   are not accepted. The new transaction `keys.rotate` announces a rotation when there is nothing else to submit (12).
9. Signatures on passports, copies and credentials are checked with the key set as of the time of issue. The
   `accord.keys.rotated` record is public only. The `keys rotate` command exists for participants of all kinds (01, 02).
10. Passports of a verifier that lost its accreditation stop giving a limit and leave the anonymous list (12).
11. The verifier marks a passport revoked before it writes the revocation: a copy issued at that moment does not slip
    past `copies` (09).
12. The person tag is bound to the role of the review's author, and the list of participants is no older than the
    closing of the deal (07).
13. A transferable document is registered by the pair (issuer, tag): someone else's registration does not take the
    issuer's place (09, 12).
14. When a device is connected, the gateway revokes the open mandates it signed itself. An AP2 refusal is always given
    as receipts (14).

**Communication and data.**
15. A long journal history comes in portions within the envelope limit. An event of any subscription carries the
    `reply_to` of its own subscription; a foreign one is dropped (10).
16. Indexer: an `after` cursor instead of `offset`, so an omission at a page seam is provable; a broken trust
    subscription is an event and `unavailable`, not silence; a query subscription is paid for like a search, numbers its
    events and closes with an explicit event; admission limits and removal by warrant are free of races (03).
17. Storage: term, quota, proofs and removal are per (owner, file) pair; the end of the term is a one-shot trigger (13).
18. On restart a node executes blocks with the saved result of proof verification (12).
19. The message catalogue and error codes were completed (10). The network's test vectors were regenerated: the
    `document.transfer` transaction changed, and the `key_rotation` and `doc_revoked` leaves appeared.

## Consequences
- The protocol changes incompatibly in several places (`document.transfer`, person tag v2, `reply_to` of events, the key
  of the `holding` leaf): this is acceptable before 1.0, not after.
- What remains: `document.use` can be sent by anyone who knows the document's tag. Only someone the document was shown
  to can compute the tag, and the record names the sender.
- The cursor functions for pages were moved to the core and paging by `offset` was removed —
  [0071](0071-cursor-only-paging.md).
- The other findings of the revision are text: formats, outdated passages, omissions in the catalogues; corrected
  together with the code.
