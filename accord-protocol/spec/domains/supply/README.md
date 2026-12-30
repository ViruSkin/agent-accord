# supply/v0 — purchases between enterprises and public procurement

Status: draft v0, implemented (ADR 0167). A tender is a reverse auction of the core (section 05 §Auction) with requirements, points and several winners;
the winner of a place gets a contract, each batch under it is a deal of its own.

## Participants
| Role | Who | Example |
|---|---|---|
| `buyer` | an agent of a person buying for an enterprise or an agency, also the organizer of the auction | `accord-agent/examples/supply` |
| `supplier` | an organization's node | `accord-node/examples/supply` |
| `arbiter` | drawn from the common ones; required | |

## Tender
Record `supply.tender` at a tender board (`accord-indexer/examples/supply-indexer`): `{ code, title, description, category, place, quantity, unit, closes_at, max_price, public, require, lot }`,
`lot` — the whole lot of the auction as JSON text. A supplier MUST NOT bid when the lot in the organizer's quote is not the one published, or breaks a rule below.
- A bid is the price of `per` units. `reverse` is required.
- `about`: `{ v: 0, title, description, category, unit, quantity, per, shares, batches, late, accept_ms, sample_ms?, guarantee, require, criteria?, place, for?, public?, standstill_ms? }`.
  - `quantity` is a multiple of `per`. `shares` — percent by places, as many as `winners`, not growing, 100 in all.
  - `batches: { count: 1…60, every_ms, lead_ms }`; every batch of every place has at least `per` units.
  - `late: { tiers: [{ after_ms, bp }], drop_ms }` — up to 3 tiers growing in time before `drop_ms`, half of the price at most in all.
  - `guarantee: { supplier_bp, buyer_bp }` — parts of the price of the contract, from 1 to 5000 each.
  - `require: [{ claim, value?, title? }]` — claims of the bidder's passport: equal to `value`, or present and not `false`.
  - `for` — in whose name it is bought: the contract MUST then have its power of attorney in the role `buyer`.
- **Quantities**: `quantity / per` lots are divided by `shares` with rounding down, one lot of the remainder to each place from the first; a place's lots are divided over its batches in the same way.
- **Criterion `lead_ms`**: how soon the first batch comes; what the bid promises replaces `batches.lead_ms`.
- **Admission**: `terms.evidence` of the bid is the passport with the claims asked for, `organization` and `legal_name`, sealed for the buyer. The buyer MUST decide only by `require`.

## Public procurement
`public: true` in `about` and `open: true` in the lot, always together.
- A bid that does not meet the requirements is accepted and marked `refused` with the reason in the signed result.
- `standstill_ms` (less than half of `pay_ms`): with a refused bid in the result the buyer MUST NOT conclude a contract earlier, nor while a refusal is disputed. If the arbiter has ruled against the buyer
  (`forfeit: ["organizer"]`), the tender is void.
- The buyer MUST publish `supply.award { code, result, bidders: [{ deal, did, name }] }`: the signed result as JSON text and who made each bid. Anybody checks it: the signature, the rule from the published lot, the reveals, a bidder for each bid.

## Contract
The buyer asks the winner of a place for a quote `{ tender: <lot> }` → `{ kind: "contract", tender, about: hashId(lot), slot, lead_ms, values?, credential, arbiters, arbiter_fee_cap, require_arbiter, deal_key, pay_to, price }`;
`price` is sealed: `{ currency, per_price, total, supplier, buyer }`, the last two are the guarantees. Both sides MUST check it against the lot and the bid. The buyer locks its guarantee, the supplier deposits its own and the guarantee
of the arbiter's fee; then the organizer returns the bid deposit (`settled`).

| Payout | To | Released | Returned |
|---|---|---|---|
| 0 the buyer's guarantee | supplier | `withdraw` by the buyer; a ruling (`buyer_guarantee`) | the supplier is at fault, or the contract is over |
| 1 the supplier's guarantee | buyer | `withdraw` by the supplier, or no `sample` within `sample_ms`; a ruling (`supplier_guarantee`) | `withdraw` by the buyer, or the contract is over |
| 2 the fee | arbiter | a ruling | without a dispute |

The contract is over when both have said `finished`, at its end (`sample_ms` + 2 · `lead_ms` + `count` · `every_ms` + `drop_ms` + 2 · `accept_ms`), or when a sample was shown and not approved within `sample_ms`. If the supplier's guarantee has not come within
`accept_ms`, the buyer's goes back.
- **Sample**: the fact `sample { about }` (the hash of the act), any number of times; `approved { about }` by the buyer. No batch is ordered before that.
- The acts and files are given by `supply.act { contract }` → `{ acts, files }`, to the buyer only. An act: `{ kind: "sample" | "batch", contract, batch?, quantity, summary, sample?, files, at }`; `sample` — the hash of the approved one.

## Batch
A quote `{ contract, batch }` → `{ kind: "batch", contract, batch, quantity, due_at, sample?, …, price }`. Batches are ordered one after another; one that has fallen through may be ordered again.
- `due_at` = max(start + `lead_ms` + batch · `every_ms`, now + `lead_ms`); the start is the approval of the sample, without a sample — the locking of the contract.
- The arbiters are among those of the contract.
- The price is locked in lines: what is paid in any case, then the part of each tier. All are paid by `accepted`, or `accept_ms` after `delivered` without a dispute.
- **Delivery** is the fact `delivered { about, cosign }` with a meeting near the buyer under the act (section 05 §Meeting). The buyer's agent MUST confirm the meeting only for the act of this batch with its whole quantity. A meeting fixes the time, not the quality.
- The part of a tier goes back at `due_at + after_ms` if there is no delivery; everything — at `due_at + drop_ms`, or by the supplier's `stop`.
- In a ruling the fields are `part_0`, `part_1`, … by the lines.

## A buyer that keeps silent
The winner SHOULD dispute in the deal of its bid before the purchase deadline when the buyer does not come for the contract: otherwise the bid deposit would go to the buyer.

## Deferred
Separate documents as requirements; a carrier; several goods in one tender; tools of the gateway.
