# 0164. A ruling can be appealed

- Status: accepted
- Date: 2026-12-30
- Extends: [0122](0122-arbiter-drawn-after-dispute.md), [0156](0156-time-to-answer-in-a-dispute.md), [0138](0138-claim-after-closing.md)

## Context
One arbiter decided once and for ever, and the money moved in the same second. A mistake could not be corrected.

## Decision
1. **An arbiter says in its quote how long its ruling can be appealed** and how long it takes to judge an appeal. If all the arbiters of the lot say so and there are at least two, the deal has an appeal, with the longest of their times. The terms are in the plan, so everybody has signed them.
2. **The ruling waits.** Until the time is over the deal stands still: no money moves and the network accepts nothing else in it.
3. **Any side may appeal by paying for one more arbiter.** The network draws it from the same lot, without the first one. The case starts anew: statements, evidence, time for an answer.
4. **The second ruling takes the place of the first and is final.** If the second arbiter is silent, the first ruling stands and the fee of the appeal comes back.
5. **The fee of the appeal is paid by whoever appeals, whatever the outcome.** The first arbiter keeps its fee.
6. **Waiting changes nothing.** The conditions of the plan are applied as at the moment of the first ruling: a deadline that passed meanwhile gives nobody anything.
7. **It works in claims after a closed deal too**, for both sides.

## Consequences
- A ruling reaches the money later by the time for an appeal. Whoever wants it at once chooses arbiters without one.
- To appeal only for the delay costs a fee and gains nothing in the deal.
- The closure says whose ruling was replaced: it is visible how often an arbiter is corrected.
- Whoever acts on a ruling beyond the deal must wait until it is in force.

## Rejected
- A panel of several arbiters from the start: every dispute would cost as much as the rarest one.
- Returning the fee to whoever wins the appeal: the network would have to judge what "won" is when the sums are hidden.
- A third instance: the end of a dispute must be known in advance.
