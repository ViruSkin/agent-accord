# 0045. Late delivery discount and tips in food delivery

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0038](0038-domain-food.md) (food delivery)

## Context
The courier promised to deliver by seven and arrived at half past seven. The food got there, but being late must cost
the courier something. And the other way round: the courier delivered quickly in a downpour, and the person wants to
thank them.

## Decision
1. **The discount is the courier's deposit, like the car's penalty in taxi.** The courier names the amount in the quote.
   The buyer sets the promised time. The courier puts up the deposit before the order is confirmed. If by the deadline
   something has been picked up but nothing handed over, the deposit goes to the buyer. If the courier picked up nothing
   because the kitchens did not give it out, it is not their fault, and the deposit is returned.
2. **A tip is an ordinary transfer to the courier's address from the agreement**, plus a message saying which order it
   is for. It is a gift after the deal: it has no place in the plan and does not hold up the deal.

## Consequences
- The core did not change.
- The discount line belongs to the courier as the payer, so the buyer's cap of 4 lines is not used up.
- Deferred: promo codes, tips to the kitchen, drawing the courier by lot.
