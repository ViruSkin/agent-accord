# ADR 0083. Foreclosure on a pledge: a court warrant, sale by the bank, the remainder to the owner

**Status:** accepted
**Date:** 2026-12-15
**Related:** ADR 0082 (loan repayment), ADR 0081 (purchase credit), ADR 0023 and 0061 (court warrant)

## Context

The borrower stopped paying (ADR 0082 sees the late payment), there is a pledge, but the bank cannot sell someone else's
item by itself. In real life this means a court and an auction: long delays, and the owner gets the part of the price
above the debt only if they are lucky.

## Decision

1. **Late payment is proven in court, outside the protocol.** Payment receipts are in the network and the schedule is
   signed in the contract: the court has something to decide on. The protocol executes the outcome.
2. **A court warrant is a general mechanism of the core** (ADR 0023): a new kind
   `scope.order = { action, object, for?, data? }` is an order to the addressee `to` to perform an action on an object
   in favour of a participant. The core checks the structure and the signature; the meaning of the action is set by the
   addressee's sphere. Which courts to trust is decided by the addressee (`courts`).
3. **On a `foreclose` warrant the registry** marks a "foreclosure" encumbrance in favour of the bank that holds the
   pledge. The owner can no longer sell the item; the bank sells it.
4. **The sale by the bank is a deal without an arbiter** (a dispute goes to the court): roles buyer, bank (seller),
   registry. The former owner's key is in the deal (`keys.owner`); they do not have to be a party to the agreement: they
   see the deal and claim their remainder.
5. **The price is divided: the debt to the bank, the remainder to the owner** at their address from the deal by which
   the item was recorded to them. The registry checks the address: it was a party to that deal.
6. **The remainder is protected even though only the owner sees its line.** The buyer puts in the debt, the remainder
   and the state fee as a single deposit; the network proves a lower bound of the deposit amount, and that bound is now
   visible to the parties in the deposit event. The registry registers only with a proven amount ≥ price + state fee,
   and the payout condition includes `deposited { by: buyer, min: price + state fee }`. The debt and the state fee are
   checked by the bank and the registry on their own lines, so the remainder is no less than declared.
7. **Registration lifts both the pledge and the bank's foreclosure** and records the item to the buyer; at the bank the
   loan is closed by foreclosure.

## Consequences

- The bank does not hold the owner's money, and the owner gets the remainder right on registration.
- An order-type warrant is useful in other spheres too: a participant (a registry, a storage, a board) executing a court
  decision.
- Network: the deposit event (`deposit`) carries the proven lower bound `min`.

## Deferred

- A price below the debt (the rest of the debt stays with the borrower). (Auctions — ADR 0084.)
- Handing over the item by warrant (a bailiff) — outside the deal.
- The bank's penalty and foreclosure costs as part of the debt.
