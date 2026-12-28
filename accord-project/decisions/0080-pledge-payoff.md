# ADR 0080. Selling a pledged item: the debt to the bank comes out of the price, the pledge is lifted by registration

**Status:** accepted
**Date:** 2026-12-15
**Related:** ADR 0078 (transfer of title), ADR 0079 (earnest money), ADR 0076 (on-site handover)

## Context

A car on credit or a mortgaged flat is sold all the time. The bank's pledge in the registry is an encumbrance, and a
transfer is not registered with it. In real life this is solved in turns and on trust: the buyer pays, the seller repays
the loan, the bank lifts the pledge, then comes registration. At each step someone is at risk: the seller got the money
and did not repay, the bank got the payoff and did not lift the pledge, the buyer paid and the registry refused.

## Decision

1. **The bank is the `lender` role in the same deal.** Roles: seller, buyer, registry, arbiter, bank. There is no
   separate deal for the payoff: everything is in one escrow.
2. **The price is split into two lines.** The seller gets the price without the debt (and without the earnest money, ADR
   0079), the bank gets the payoff amount (the `payoff` payout). The buyer pays the same full price as without a pledge.
3. **The bank gets its money on the same registry fact as the state fee:** `registered`. If the registry refuses, or the
   deadline passes without registration, the bank's line is cancelled, the money goes to the buyer and the pledge stays.
   The arbiter decides a dispute (the `payoff` amount in the ruling).
4. **The bank confirms that the payoff is locked:** it sees exactly the amount of the debt on its line — the
   `payoff_locked` fact. Only it sees the amount, so it is the one to confirm (as the seller does for the price, ADR
   0078 item 5).
5. **The registry registers only after `payoff_locked`** and in a single action: it lifts this bank's pledge and records
   the transfer. Any other encumbrance (an arrest, another bank's pledge) is a refusal, as before.
6. **The bank tells the amount of the debt only to a buyer who came with the borrower's quote** in which the bank is
   named as the lender: the seller's signed quote is their consent to disclose the debt.
7. **If the debt is greater than the price, there is no deal** (the seller would have to pay extra; this is in
   "Deferred").

## Consequences

- No side is at risk: the seller does not hold other people's money, the bank does not lift the pledge before the money,
  the buyer does not pay without registration.
- The plan has up to 5 payouts; with earnest money, 7 (the limit is 8).
- The rule does not depend on the kind of item: a car, a motorbike, a flat, a boat — all the same.

## Deferred

- A debt greater than the price: the seller's extra payment into the same deal.
- Interest accruing between the quote and the registration.
