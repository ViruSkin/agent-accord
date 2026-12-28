# 0093. The "securities" sphere: orders with earnest money, direct settlement

- Status: accepted as a direction
- Date: 2026-12-16
- Extends: [0091](0091-securities.md) (securities in the network), [0092](0092-call-auction.md) (call auction),
  [0087](0087-domain-exchange.md) (two assets in one deal)

## Context
The core can keep a security in a shielded wallet, exchange it for money at once, and match orders at a single price.
Before matching it is not known who pays whom: money and securities cannot be locked in advance to a recipient. So
matching comes first, then settlement, and in between a participant can drop out: submit an order, move the price with
it and not settle.

## Decision
1. **Profile `stocks/v0`** (`accord-protocol/spec/domains/stocks`). The venue is an organization with `venue_license`;
   an investor is a person through an agent, or an organization; the arbiter is for disputes over marks.
2. **An order is a deal with the venue, with earnest money.** The terms contain only the commitment. The earnest money
   is a share of the order's limit (`margin_bp`), no less than a minimum: a fake order costs in proportion to how far it
   could have moved the price.
3. **Settlement is directly between the buyer and the seller**, by a "securities against money" deal (ADR 0087). Each
   side derives its id and the hidden condition's salt from the result itself; the venue is only an observer in it.
4. **Whoever did not settle loses the earnest money**, and the venue passes it to the counterparties. A buyer's delay is
   not blamed on the seller.
5. **The venue holds neither money nor securities.** It sees orders only after closing and cannot front-run them.

## Consequences
- A broker, a clearing house and settlement "in two days" are not needed: settlement is in a block, right after the
  result.
- The network sees neither securities, nor quantities, nor prices: only earnest money, commitments and condition hashes.
- The venue marks the outcome of settlement itself; if it did not, the investor files a dispute before the earnest money
  deadline with the network's closure certificates of the settlement deals; the arbiter checks them with a common
  function (`settleFindings`), and the party in the wrong bears the arbiter's fee.
- If a mark does not follow the result (distorted executions, price or signature), the agent does not settle on it and
  disputes at once; the arbiter recalculates the result from the investor's order, checked against the commitment
  (`orderFindings`).

## Deferred
- Compensation for an order dropped from the result. (Restart in the middle of a period is done: state in files, a
  network snapshot, one-shot triggers.)
- ~~Order coverage instead of earnest money~~ — done: ADR 0094 (line move); earnest money was replaced by coverage with
  a penalty.
- Dividends and coupons, voting, margin, short selling.
