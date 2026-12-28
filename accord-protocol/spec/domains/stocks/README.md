# Sphere "securities" — profile stocks/v0

ADR 0093 (on the core: securities in the network — ADR 0091, call auction — ADR 0092, line move — ADR 0094).
Implementation: `accord-node/examples/stocks/` (venue), `accord-agent/examples/stocks/` (investor), registry —
`accord-verifier/examples/stocks-registry`, catalog — `accord-indexer/examples/stocks-indexer`, scenarios —
`accord-e2e/test/stocks.test.ts`.

## Roles
- `investor` — a person through an agent, or an organization; the payer of the order cover.
- `venue` — the venue: an organization with the claim `venue_license` from a registry. Matches orders, signs the result,
  holds neither money nor securities.
- `arbiter` — disputes over the venue's marks; drawn by the network after a dispute (spec 06), not a role of the agreement.
- In a settlement deal: `buyer` (the payer), `seller` (a deposit in securities), `venue` (an observer, without payouts).

Securities are issued by a depository (the network role `depository`, spec 12 §Securities).

## Catalog
Schema `stocks`: `stocks.venue` — the venue's card; `stocks.listing` (key `asset`) — ISIN, name, settlement
currency. There are NO prices in the catalog: the price is the result of the period.

## Period quote
The request is `{ call: "ISIN" }`. The response (`PeriodTerms`) contains: `market`, `asset`, `currency`, `closes_at`,
`reveal_window_ms`, `settle_ms`, `margin_bp` (the penalty for a settlement default — a share of the cover), `arbiters`,
`deal_key`, `pay_to`, `credential` (with `venue_license`). The agent MUST check the passport and the license, the
security, and that orders are still being accepted.

## Order
A deal of `investor` and `venue` with an arbiters' lot. Terms: `{ market, commit, reveal_ms, settle: { key, pay_to } }` and the
payment — the cover to the venue (payout 0): a buyer — `qty · limit` in the currency of the period, a seller — `qty`
securities; the arbiter's fee comes from the deposits (payout 1). The cover line is locked **without an opening**: the
venue learns the side and the size only from the disclosure. `commit` is the order's digest (spec 05 §Call auction);
`reveal_ms` is until the close plus the reveal window; `settle` is the investor's role key and address for settlement.

The plan (`orderPlan`), P = `reveal_ms + 3 · settle_ms`:
- move (`move: filled/venue`, spec 12 §Line move) — after `filled`, into the settlement deals from `data.moves`;
- to the venue — the penalty `defaulted { penalty }` (a hidden amount, `⌈cap · margin_bp / 10⁴⌉`) at P without `settled`
  and without a dispute; or by the arbiter's ruling; the remainder goes back;
- everything back — `unfilled`; `settled`; no `reveal` by the reveal deadline; no `filled` by P; no `defaulted` by P.

The venue MUST refuse an order after the close, with a repeated digest, with a reveal deadline that does not follow the
close, and with a plan that does not follow the profile.

## Result and marks
At the moment of the close the agent discloses the order with the fact `reveal { order, salt, cover }`, where `cover` is
the opening of the cover line encrypted for the venue. After the reveal window the venue matches the orders (spec 05):
an order whose cover does not match the line in the network, or is less than required for its side and limit price, goes
into the result as undisclosed. Each disclosed order gets `filled { result, legs, moves }` or `unfilled { result }`.
`moves` are the settlement deals of the fills and the hashes of their plans and keys (`movesOf`): the network lets the
cover be moved only there. `legs` are the fills of the order: `{ settle, side, qty, counter, me, watch }`, where
`settle = hashId({ settle: market, buy, sell })`, `counter` is the counterparty's key and address, `watch` is the
venue's key in the settlement deal. The agent MUST check the result (`verifyCallResult`) and that the fills in the mark
and `moves` are exactly its own according to the result.

## Settlement of a fill
Deal `settle`, `keys: { buyer, seller, venue }`. The hidden condition of the seller's deposit is
`commit = H([qty, asset(ISIN), salt], COND)`, `salt = bindField("stocks-settle:" market ":" buy ":" sell ":"
salt of the seller's order)`: the participants of the result know the salt, the network does not.
```
done = deposited { by: seller, min: 1, commit }
0 → to the seller (the buyer's money, qty · price)   release: done
1 → to the buyer (the seller's securities, qty)      release: done
refund_all: deadline settle_ms and not done
```
The buyer moves the money from the order cover (opening the settlement deal) by `settle_ms` after the result; the
seller, having seen it (amount, currency, plan, keys — according to the result), moves the securities from its cover as
a deposit with a proof of the condition. The money and the securities do not leave escrow from the submission of the
order until settlement. The network releases both payouts at once. Several fills are moves in turn: each leaves the
remainder as a new cover line.

## Outcome
The venue decides the outcome of a fill by the events of the settlement deal, not by the clock: closed by a payout —
both performed; by a refund — the seller did not move the securities, if the buyer moved the money in time, otherwise
the buyer is at fault. If there is no settlement deal by `settle_ms` after the result, a one-shot trigger applies: the
buyer is at fault. An order whose fills are all in order gets `settled`; the others get `defaulted` with a penalty. The
venue receives the penalty from the cover at P and MUST pass it to the counterparties of the fills, in proportion to the
quantity (in the currency of the cover: in money or in securities).

## Dispute
- An investor that has settled all its fills (the settlement deals are closed by a payout) but has no `settled` by the
  time `P − settle_ms / 2` MUST submit `disputed` (by a one-shot trigger, before the penalty deadline), deposit the
  arbiter's fee (payout 1) and send the arbiter the evidence `{ legs, certs }`: the fills from the mark and the
  network's closure certificates of the settlement deals (signed by the validators).
- On `disputed` the venue MUST post the same guarantee of the arbiter's fee.
- The arbiter checks the evidence (`settleFindings`): there is a certificate for each settlement deal, the parties' keys
  are from the mark, it is closed by a payout. If everything matches — `ruling { deposit: 0, forfeit: [venue] }`: the
  cover goes back, the arbiter's fee is paid by the venue.
- After a dispute the venue passes the penalty to the counterparties only in the amount the arbiter awarded it.

- **Dispute over the result.** The mark `filled` does not match the result (the signature, the recalculation of the
  price and the fills, one's own order, the fills in the mark — `verifyCallResult`, `legErrors`): the agent MUST NOT
  move the cover under it and MUST open a dispute at once with the evidence `{ result, order, salt, legs }`. The arbiter
  checks it with `orderFindings`: first, that the order with the salt matches the digest in the deal terms (the investor
  cannot slip in another one), then it recalculates the result. A violation by the venue —
  `ruling { deposit: 0, forfeit: [venue] }`. A counterparty whose buyer did not pay because of a distorted mark is not
  at fault: the venue marks it `settled`.

## Restart
The venue and the agent MUST store the state of the orders and the period so that after a restart they continue from the
same place: events of open deals — from the network snapshot, deals closed in their absence — by their facts and
closing, deadlines (disclosure, result, the buyer's lateness, dispute) — by one-shot triggers; a deadline that passed
while the participant was down fires at once. What has been done (disclosure, mark, move, guarantee to the arbiter,
passing on the penalty) MUST NOT be repeated: what is already in the network or in the file is not done again. The venue
MUST process the snapshot before the result: disclosures that arrived in its absence are included in the matching.

## Deferred
- An order dropped from the result: the cover returns by itself (no `filled` by the deadline), but the trade did not
  happen — whether compensation from the venue is needed.
- Dividends, voting, margin, short selling.
