# 0145. The time for an answer to a claim runs from its delivery

- Status: accepted
- Date: 2026-12-29
- Extends: [0138](0138-claim-after-closing.md) (claims), [0142](0142-new-address-for-arbiters.md) (a new address)

## Context
The three days for an answer ran from when the claim was made. Whoever was away or had moved could learn of the claim an hour before the end, or after it, and lose
without a word.

## Decision
1. **From the delivery.** The three days begin when the claim has reached the other side.
2. **The arbiter tries for 14 days.** Until then it does not rule without the other side. After that it may: hiding does not help.
3. **An upper limit.** A claim delivered at the very end of the 14 days still gives three days, but not more: an answer is due no later than 17 days after the claim.
   With a shorter term of the claim everything shrinks so that at least half of the term is left for the ruling.

## Consequences
- A claimant whose opponent cannot be reached waits up to 14 days instead of three. An opponent that is reached has three days, as before.
- The arbiter may set both times in its settings: `answer_ms`, `reach_ms`.

## Rejected
- No limit: whoever does not want a ruling would simply not answer the arbiter.
