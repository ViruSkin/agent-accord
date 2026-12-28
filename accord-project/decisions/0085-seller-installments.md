# ADR 0085. Seller installments: first payment at once, the rest on schedule, the pledge held by the seller

**Status:** accepted
**Date:** 2026-12-15
**Related:** ADR 0081 (purchase credit), ADR 0082 (repayment on schedule), ADR 0083 (foreclosure)

## Context

A developer, a car dealer or a private seller is ready to sell in installments: part of the price at once, the rest in
payments. Usually ownership passes after the last payment, or the seller keeps the documents: the buyer lives with the
risk for months, and the seller with the risk that the item will "disappear".

## Decision

1. **Installments are a loan where the lender is the seller itself.** The mechanism is the same as for a bank (ADR
   0081–0082); there is no separate role: the seller does not put in money, it just does not receive part of the price
   at once.
2. **The terms are in the seller's quote** (`installments: { amount, schedule }`): how much is owed (no more than a
   share of the price under its terms) and the repayment schedule. The quote is signed in the deal, so the schedule
   cannot be changed.
3. **The buyer pays the first payment at once** (the price without the installment amount) — their line to the seller;
   the state fee and charge are as usual.
4. **Registration transfers the item to the buyer and by the same record sets the seller's pledge.** The buyer is the
   owner from the first day, and the seller is protected by the pledge.
5. **Repayment is as with a bank:** separate agreements for each payment, the agent pays by a one-shot trigger, early
   repayment is the remainder without interest, late payment is a one-shot trigger at the seller, and once repaid the
   seller itself lifts the pledge. The seller runs this with the same module as a bank.
6. **The grace period before a payment is late MUST cover the processing of the payment**: the agent starts paying
   exactly on the due date, while the agreement and the lock in the network take time.

## Consequences

- Neither the seller nor the buyer needs to trust: the buyer has the title, the seller has the security.
- On late payment the seller forecloses itself, like a bank (ADR 0083): a court warrant in its name, a sale at auction
  (ADR 0084) with a minimum price not below the debt; from the price, the debt goes to the seller and the remainder to
  the buyer-owner. There is no separate mechanism: the seller runs installments, auctions and foreclosure with the same
  module as a bank.

## Deferred

- Installments together with a bank loan or earnest money.
