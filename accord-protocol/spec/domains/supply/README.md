# supply/v0 — purchases between enterprises and public procurement

Status: draft v0, implemented (ADR 0167, 0168). A tender is a reverse auction of the core (section 05 §Auction) with requirements, points and several winners;
the winner of a place gets a contract, each batch under it is a deal of its own.

## Participants
| Role | Who | Example |
|---|---|---|
| `buyer` | an agent of a person buying for an enterprise or an agency, also the organizer of the auction | `accord-agent/examples/supply` |
| `supplier` | an organization's node | `accord-node/examples/supply` |
| `arbiter` | drawn from the common ones; required | |

## Tender
A tender board (`accord-indexer/examples/supply-indexer`) also has `supply.supplier { name, categories, description }`. Record `supply.tender`: `{ code, title, description, category, delivery?, place?, quantity, unit, closes_at, max_price, public, require, lot }`,
`lot` — the whole lot of the auction as JSON text. A supplier MUST NOT bid when the lot in the organizer's quote is not the one published, or breaks a rule below.
- A bid is the price of `per` units. `reverse` is required.
- `about`: `{ v: 0, title, description, category, unit, quantity, per, shares, batches, late, accept_ms, sample_ms?, guarantee, require, criteria?, delivery?, place?, for?, public?, standstill_ms?,
  items?, stages?, buyers?, experience?, low?, ask_ms?, extra_bp?, index?, subcontract?, owners? }`; the last ones — §Rules of a tender.
  - `quantity` is a multiple of `per`. `shares` — percent by places, as many as `winners`, not growing, 100 in all.
  - `batches: { count: 1…60, every_ms, lead_ms }`; every batch of every place has at least `per` units.
  - `late: { tiers: [{ after_ms, bp }], drop_ms }` — up to 3 tiers growing in time before `drop_ms`, half of the price at most in all.
  - `guarantee: { supplier_bp, buyer_bp }` — parts of the price of the contract, from 1 to 5000 each.
  - `require: [{ claim, value?, title? }]` — claims of the bidder's passport: equal to `value`, or present and not `false`.
  - `delivery` — who brings the goods: `supplier` or `buyer` (the buyer collects them at the supplier's). How that side does it — by its own transport or by a delivery service — is its own matter. Without `delivery` it is a service: nothing is carried, `place` is optional.
  - `for` — in whose name it is bought: the contract MUST then have its power of attorney in the role `buyer`.
- **Quantities**: `quantity / per` lots are divided by `shares` with rounding down, one lot of the remainder to each place from the first; a place's lots are divided over its batches in the same way.
- **Criterion `lead_ms`**: how soon the first batch comes; what the bid promises replaces `batches.lead_ms`.
- **Admission**: `terms.evidence` of the bid is `{ passport, deals?, proposal? }` sealed for the buyer: the passport with the claims asked for, `organization`, `legal_name` and `owners`. The buyer MUST decide only by what the lot announces: `require`, `experience`, `owners`, a proposal for the judges.

## Rules of a tender
All optional and announced in the lot (ADR 0168).
- **`items: [{ title, unit, quantity, per }]`** (up to 32; `quantity` and `per` of the whole are 1): the lot has `parts` with the names `item_0`, `item_1`, … and `count` = `quantity / per`. Every item is divided by the rule of quantities on its own.
  With `stages: true` batch k is the whole of item k: one winner, a batch for each item.
- **One owner** (`one_per_group` in the lot): the claim `owners` of an organization's passport is a list of marks, reputation anchors (section 09) of its owners in the sphere `owner`, put there by the registry from its own book. A bidder MUST show it,
  even empty. Bids with a common mark, also through a third one, get one `group`. `about.owners` (only with `public`) — the marks of the buyer: whoever has one of them does not take part.
- **Questions**: `supply.ask { lot, text }` to the buyer until `ask_ms` before the closing; the answer is the record `supply.answer { code, tender, question, answer }`. The buyer MUST NOT say who has asked, and an answer does not change the lot.
- **`low: { bp, guarantee_bp }`**: if the price is below `bp` of the middle one of the other bids taking part (the lower of two middle ones), and there are at least two of them, the supplier's guarantee is `guarantee_bp`.
- **`experience: { deals, within_ms? }`**: `evidence.deals` is `[{ cert, link }]`, the certificate of closing (section 07) and the proof of the deal key by the bidder. A deal counts once, if the network is trusted, the key is that of a role in it, it was closed
  within the time, without a refund, and the role has not lost a stake by a ruling.
- **Judges**: the bidder puts `proposal: { text, files }` into `evidence`. After the closing the buyer sends each judge `supply.judge { lot, url, bids: [{ commit, text, files }] }` and gets `supply.judged { lot, bids: [{ commit, judgement }] }`. There MUST NOT be names there.
- **`extra_bp`**: a batch above the contract — a quote `{ contract, extra: [quantity by items] }`, whole lots at the price of the contract; all of them together are at most `extra_bp` of the contract's quantity.
- **`index: { issuer, series, base, cap_bp }`**: the price of a batch is price · value / `base`, rounded down, not further than `cap_bp` either way. The value is the common fact (section 12) of the issuer on the topic of
  `{ supply_index: { series, month } }`, `{ value }`, of this month or, while it is not posted, of the one before.
- **`subcontract: true`**: the subcontractor signs `{ contract, supplier, part, evidence, by }` (`supply.consent`), its passport is sealed for the buyer; the supplier passes it on by `supply.subcontract { contract, consent }`. The buyer checks `require` and submits
  the fact `subcontractor { about }`; after that an act may have `by`. Without this rule an act with `by` MUST NOT be accepted.
- **`buyers: [{ did, share, sig }]`** (2–16, percent, 100 in all; the first is the organizer): each signs the lot without the signatures. Each buyer asks the organizer `supply.winner { lot, slot }` → `{ result, bid }`, checks the result and concludes its own contract; its quantity is by its share.

## Tender control
An enterprise that pays from a joint purse MAY give the vote for sums above its threshold to a control agent (`accord-agent/examples/enterprise/tender-control.ts`). Before the money is asked for, the buyer sends it `supply.control { lot, result, bid, contract }`:
the signed result and the two agreements. It votes only if it has seen this very lot on a board at the time of the announcement, the tender was open long enough, the supplier has won it and the sum is not above the price of the bid. This is between the members of the purse:
the supplier does not notice it.

## Public procurement
`public: true` in `about` and `open: true` in the lot, always together.
- A bid that does not meet the requirements is accepted and marked `refused` with the reason in the signed result.
- `standstill_ms` (less than half of `pay_ms`): with a refused bid in the result the buyer MUST NOT conclude a contract earlier, nor while a refusal is disputed. If the arbiter has ruled against the buyer
  (`forfeit: ["organizer"]`), the tender is void.
- The buyer MUST publish `supply.award { code, result, bidders: [{ deal, did, name }] }`: the signed result as JSON text and who made each bid. Anybody checks it: the signature, the rule from the published lot, the reveals, a bidder for each bid.

## Contract
The buyer asks the winner of a place for a quote `{ tender: <lot> }` → `{ kind: "contract", tender, about: hashId(lot), bid, slot, lead_ms, values?, credential, arbiters, arbiter_fee_cap, require_arbiter, deal_key, pay_to, price }`;
`bid` — the deal of the bid that has won. `price` is sealed: `{ currency, per_prices, total, supplier, buyer, low? }`: prices by items, then the guarantees. Both sides MUST check it against the lot and the bid. The buyer locks its guarantee, the supplier deposits its own and the guarantee
of the arbiter's fee; then the organizer returns the bid deposit (`settled`).

| Payout | To | Released | Returned |
|---|---|---|---|
| 0 the buyer's guarantee | supplier | `withdraw` by the buyer; a ruling (`buyer_guarantee`) | the supplier is at fault, or the contract is over |
| 1 the supplier's guarantee | buyer | `withdraw` by the supplier, or no `sample` within `sample_ms`; a ruling (`supplier_guarantee`) | `withdraw` by the buyer, or the contract is over |
| 2 the fee | arbiter | a ruling | without a dispute |

The contract is over when both have said `finished`, at its end (`sample_ms` + 2 · `lead_ms` + `count` · `every_ms` + `drop_ms` + 2 · `accept_ms`), or when a sample was shown and not approved within `sample_ms`. If the supplier's guarantee has not come within
`accept_ms`, the buyer's goes back.
- **Sample**: the fact `sample { about }` (the hash of the act), any number of times; `approved { about }` by the buyer. No batch is ordered before that.
- The acts and files are given by `supply.act { contract }` → `{ acts, files }`, to the buyer only. An act: `{ kind: "sample" | "batch", contract, batch?, quantity, summary, sample?, parcel?, by?, files, at }`, `quantity` — a list by items; `sample` — the hash of the approved one, `parcel` — the id of the deal with a delivery service.

## Batch
A quote `{ contract, batch }` → `{ kind: "batch", contract, batch, quantity, due_at, sample?, extra?, index?, …, price }`. Batches are ordered one after another; one that has fallen through may be ordered again.
- `due_at` = max(start + `lead_ms` + batch · `every_ms`, now + `lead_ms`); the start is the approval of the sample, without a sample — the locking of the contract.
- The arbiters are among those of the contract.
- The price is locked in lines: what is paid in any case, then the part of each tier. All are paid by `accepted`, or `accept_ms` after `delivered` without a dispute.
- **Delivery** is the fact `delivered { about, cosign }` by the supplier with the buyer's signature under the act of this batch with its whole quantity. The signature fixes the time, not the quality. The buyer's agent gives it
  - at a meeting (section 05 §Meeting) — when one side comes to the other with its own transport;
  - for a parcel (`parcel/v0`; `sender` — the supplier, `recipient` — the buyer) named in the act: `supply.received { batch, about }` → `{ cosign }`. With `delivery: "supplier"` the supplier pays for the way, and the buyer MUST sign once
    the last leg has `passed` the parcel to it. With `delivery: "buyer"` the buyer pays (`paid_by: "recipient"`), and it MUST sign once the supplier has `passed` the parcel to the first leg. One parcel brings one batch. The supplier SHOULD dispute if the buyer refuses,
    or is silent until the next part of the price would be lost.
- **A service** (no `delivery`): the supplier submits `delivered { about }` without the buyer's signature; the act with files is taken with `supply.act`. The buyer has `accept_ms` to check; if the result is not there or is not what was agreed, it disputes.
- With `delivery: "buyer"` the supplier submits `ready` when the goods are waiting. After it the parts of tiers and the price are not returned for lateness; goods not collected within `drop_ms` after `ready` are paid without a dispute. `accept_ms` runs from the
  collection, so it includes the way to the buyer.
- The part of a tier goes back at `due_at + after_ms` if there is no delivery; everything — at `due_at + drop_ms`, or by the supplier's `stop`.
- In a ruling the fields are `part_0`, `part_1`, … by the lines.

## A buyer that keeps silent
The winner SHOULD dispute in the deal of its bid before the purchase deadline when the buyer does not come for the contract: otherwise the bid deposit would go to the buyer.

## Deferred
Separate documents as requirements; one batch in several parcels; tools of the gateway.
