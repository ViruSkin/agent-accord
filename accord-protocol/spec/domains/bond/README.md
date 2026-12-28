# Bond to a board — profile bond/v0

ADR 0021. A common profile for any board that needs the author's risk to stand behind a record (a classifieds board,
news). Implementation: the author's agent — `accord-agent/examples/bond/`, the board —
`accord-indexer/examples/bond/bond-desk.ts`.

## Roles
`author` (pays), `host` (the board), `arbiter`.

## The board's quote
`{ what, deposit, term_ms, arbiters, arbiter_fee_max, deal_key, pay_to, rules? }` — what the bond is for (`what` is
defined by the board: a listing, an eyewitness), the amount, the term, its arbiters, the arbiter's fee ceiling, the
rules.

## Arbiter
The author requests quotes from all common arbiters (`total` — the amount of the bond) and attaches them to the offer
(`arbiter_quotes`). The arbiter is drawn by lot with `pickArbiter` from those whose fee is not above `arbiter_fee_max`,
seed `bond|<board quote id>`. The board MUST check the draw.

## Plan (payouts)
0. `host` — from the author's deposit, the amount from the ruling (`ruling.host`), released by the arbiter's ruling.
1. `arbiter` — from the parties' deposits (`from_deposits`), released by the ruling; `forfeit_from: ruling.forfeit`.

Full refund to the author: the author's `withdrawn` or the term `term_ms` — only if the board has not declared `disputed`;
the board's `released` — always.

## Complaint and dispute
- `bond.complaint` — `{ about, text, evidence }` to the board; the reply `bond.complaint.ok` — the complaint with its
  `id`, `bond` (the bond behind the record, or null) and `status`.
- The board opens the dispute: a deposit for `arbiter` (the fee from the arbiter's quote), the fact `disputed`, a
  statement to the arbiter (spec 06) with the complaint.
- The ruling is `ruling` with `host` and `forfeit`. If `forfeit` contains `author`, the author's deposit is lost.

## Deferred
- A complainant's deposit, a dispute without the board.
- Appeal.
