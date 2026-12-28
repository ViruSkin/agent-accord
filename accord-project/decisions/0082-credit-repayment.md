# ADR 0082. Purchase credit repayment on schedule, lifting the pledge

**Status:** accepted
**Date:** 2026-12-15
**Related:** ADR 0081 (purchase credit), ADR 0080 (pledged item), ADR 0037 (recurring payments)

## Context

A purchase loan (ADR 0081) has been issued and the pledge recorded, but how to repay it has not been decided. Known
abuses: the bank "does not see" a payment and charges for lateness, changes the payment amount, does not lift the pledge
after repayment; debits more than it is due.

## Decision

1. **The schedule is in the bank's quote** (`schedule: { period_ms, principal[], amounts[] }`), that is, signed in the
   purchase deal. The parts of the principal add up to the loan; a payment is a part of the principal plus interest.
   Time is counted from the time of the registration fact: both the bank and the borrower see it, so there is nothing to
   argue about.
2. **Payments follow the general rule of recurring payments** (spec 05, ADR 0037): each is a separate agreement (roles
   `borrower`, `creditor`) with a reference to the purchase deal and the payment number, and the money goes to the bank
   at once. The signed agreement is the receipt. The bank does not debit anything itself.
3. **The borrower's agent pays by a one-shot trigger at the moment of the payment** and only the amount from the
   schedule: the agent does not pay a different amount in the bank's quote. Without the person's consent (autopay) the
   agent only tells them.
4. **The bank accepts payments in order** — only the next unpaid one — or the whole remainder.
5. **Early repayment is the remaining principal without interest.** The bank keeps the remainder in the loan record: it
   answers by the same figure if the item is sold with the pledge (ADR 0080).
6. **Late payment is a one-shot trigger at the bank** at the moment of the payment deadline plus the grace period from
   its terms. What follows (a penalty, foreclosure) is outside the example.
7. **Once repaid, the bank itself lifts its pledge in the registry** (`property.lift`): the registry lifts only the
   sender's pledge.

## Consequences

- Receipts are in the network: "we did not see the payment" does not happen. The payment amount is fixed in the
  contract.
- The core does not change: agreements, payouts and quotes already existed.

## Deferred

- (foreclosure — ADR 0083).
- A late payment penalty; changing the schedule (a new agreement); a floating rate.
