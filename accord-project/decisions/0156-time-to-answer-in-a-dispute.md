# 0156. Each side of a dispute has time to answer

- Status: accepted
- Date: 2026-12-29
- Extends: [0122](0122-arbiter-drawn-after-dispute.md)

## Context
A claim after a deal has a time for the answer, a dispute in an open deal had none. The arbiter could rule as soon as one side had spoken, and nothing told the other side how long it had.

## Decision
1. **The case says until when the sides may answer** and who has not spoken yet. The time is the arbiter's, three days by default.
2. **No ruling before that** while a side whose money is at stake has not spoken. As soon as all of them have, the arbiter may rule.
3. **The time never takes more than half of what is left** until the last deadline of the payment plan: the arbiter needs the rest.

## Consequences
- Silence does not stop the case: when the time is over the arbiter rules on what it has.
- A side that has already been paid or refunded is not waited for.

## Rejected
- A time set by the network: it does not know the case, and spheres differ from minutes to months.
