# 0173. Long schedules in one deal

- Status: accepted
- Date: 2026-12-31
- Extends: [0101](0101-domain-credit.md)

## Context
The profile of a loan allowed 36 installments, and the network took 8 payouts in a deal: with the collateral and the loan itself, no more than 6 installments. The plan could not simply be made longer
either: every installment repeated the whole schedule in its condition of cancellation, so the plan grew as the square of its length.

## Decision
1. **A plan has up to 40 payouts** and is no longer than 64 KB.
2. **A condition can refer to an earlier payout of the same plan**: released or cancelled. An unpaid installment is cancelled when the collateral has gone to the lender — one short condition instead of the
   whole schedule.
3. Only a payout with a smaller number can be named. The network looks at the payouts in order, so there are no loops and one pass is enough.

## Consequences
- A loan for three years is one deal: the collateral and all the installments follow one plan.
- The plan is read once by each side and kept by the network until the deal is closed: about 12 KB for 36 installments.

## Rejected
- A new deal for every year with the collateral moved into it: at every change there would be somebody who has not come.
- Names for repeated conditions: a second language inside the plan.
