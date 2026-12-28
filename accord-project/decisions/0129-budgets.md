# 0129. Budgets: a part of a joint purse for a department, a trip, a renovation

- Status: accepted
- Date: 2026-12-28
- Extends: [0127](0127-joint-purse.md) (joint purse), [0128](0128-enterprise-as-one-party.md) (enterprise)

## Context
An enterprise gives a kitchen, an office, a shop money for a month; a family sets aside money for a trip. Doing this with rules inside one purse would show the whole
purse to everybody, and the limits of many people would add up to more than the budget.

## Decision
1. **A budget is a purse of its own** with its own members and rules, filled from the parent purse. It cannot be overspent: there is no other money in it. Its people do
   not see the parent purse.
2. **The plan is a part of the charter**: from which purse, how much, from when, how often (a month, another period, once), until when, and whose votes send the rest back.
3. **One consent for all periods.** The members of the parent purse agree to a plan once; then their agents vote for exactly this payment: this purse, this amount, one per
   period. Another amount or another purse is a new question. A consent can be taken back.
4. **At the beginning of a period** the rest goes back and the full amount comes: money is not hoarded. At the end everything goes back, and so does what comes later.
5. **Anybody who may send it steps in** if the first one is offline. The payment is the same whoever makes it, and the network accepts it once.
6. **The network did not change.** It guarantees the most a department can spend and whose votes move the money. That the part comes on time and the rest goes back is the
   agents' work: if none of the managers is online, it happens when one appears.

## Consequences
- Moments are one-shot triggers at the beginning of a period and at the end; nothing is polled.
- If the parent purse has too little money, the part comes as soon as there is enough.
- Money of the department locked in a deal at the end of a period is not a part of the rest; a refund stays with the department until the next period.
- A budget can have budgets of its own.
- Deferred: letting a department keep what it has saved.
