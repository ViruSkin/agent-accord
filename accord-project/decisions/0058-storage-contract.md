# 0058. Storage contract: proof deadlines as payment stages

- Status: accepted
- Date: 2026-12-05
- Extends: [0032](0032-storage.md), [0056](0056-proof-of-storage.md)

## Context
Proofs of storage (ADR 0056) were delivered by subscription but did not affect the money: the storage was paid in
advance whether or not it kept the file. The storage contract existed only in the specification.

## Decision
1. **Proof deadlines are payment stages** (spec 05 §Stages): a separate payout to the storage for each deadline.
   Payment for all deadlines is locked at once.
2. **Meeting a deadline is the `held_k` fact** with the proof's hash; the block time of the fact is the witness that the
   storage was in time. The payout comes when the owner accepted (`accepted_k`) or the review period passed without a
   dispute.
3. **Not proven by the deadline plus the window — the payout is cancelled** and the money goes to the owner, without the
   owner's involvement, by the network.
4. **The deadline is a plan deadline:** the network makes a block exactly at the deadline, and that block is the
   deadline's beacon, so the challenge appears on time even if nothing else is happening in the network.
5. **The storage's deposit** goes to the owner by the arbiter's ruling; the arbiter is drawn by lot from the common
   ones; a dispute over an incorrect proof is checked deterministically.

## Consequences
- A storage gets money only for proven storage; one that lost the file loses payment for the uncovered deadlines.
- Up to 4 deadlines per contract (shielded escrow lines); longer terms need a new contract (as with recurring payments,
  ADR 0037).
- An owner who went offline does not lose money: acceptance is by silence after the review period, cancellation is by
  the network.
