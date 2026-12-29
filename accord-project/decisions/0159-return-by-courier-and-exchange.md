# 0159. Return by courier and exchange

- Status: accepted
- Date: 2026-12-29
- Extends: [0041](0041-commerce-cancel-return.md), [0137](0137-partial-return.md)

## Context
Goods could be returned only at the counter and only for money.

## Decision
1. **A return by courier** is a deal of three: the buyer, the shop, the carrier. The shop pays the carriage up to the limit in its rules and locks both the refund and the carriage before the goods leave the buyer.
2. **Each handover is a meeting.** After the buyer has given the goods to the courier, the buyer is no longer responsible for them.
3. **The shop inspects within a set time**, then accepts or disputes. Silence is acceptance. That is why such a return needs an arbiter common to all three.
4. **Not carried in time** — the buyer is refunded all the same, the courier is not paid.
5. **An exchange** is for another variant of the same product at the same price, at the counter. The shop locks the price as a pledge: the goods are taken back but the others are not given — the money goes to the buyer.

## Consequences
- Without a common arbiter there is only the counter.
- After an exchange the new goods take the place of the old ones in the purchase: they can be returned within the same period.

## Rejected
- Money first, goods later: either side would have to trust the other.
- An exchange with a price difference: a return and a new purchase do the same.
