# 0092. Call auction: one price per period, orders sealed

- Status: accepted
- Date: 2026-12-16
- Extends: [0084](0084-auction.md) (sealed auctions), [0091](0091-securities.md) (securities)

## Context
On a continuous exchange an order is seen by whoever runs the order book and by whoever stands closest to it: they
manage to buy earlier and sell higher. Speed wins, not price. A sealed auction (ADR 0084) solves this for one lot and
one winner; an asset that many buy and sell at the same time needs a market where two sides meet.

## Decision
1. **The core profile `call-auction/v0`** (spec 05 §Call auction) is general, like auctions: the sphere supplies the
   asset and the settlement.
2. **Orders are sealed until the period closes.** The venue receives only a commitment. After closing the participants
   reveal their orders; those who did not reveal do not take part.
3. **One price per period** — the one with the largest volume, then with the smallest imbalance. All executions are at
   that price: a buyer with a limit above the price pays the price, not their limit.
4. **Allocation without time.** The best limits come first; equal ones go by the commitment, which cannot be chosen in
   advance. The margin is filled partially.
5. **The result is signed by the venue and checked by everyone.** A participant recalculates the price and the
   executions independently; an error or a missing order is visible to them at once and provable by the signature.

## Consequences
- An order cannot be front-run: nobody sees it before closing, the venue included.
- The period's price is common: a small participant gets the same price as a large one.
- Settling the executions is the sphere's business: for securities it is a "securities against money" deal (ADR 0087,
  0091).

## Deferred
- ~~Execution guarantee~~ → ADR 0093: earnest money with the order; whoever wrecks the settlement loses it to the
  counterparty.
