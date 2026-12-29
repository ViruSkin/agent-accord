# 0152. The principal acts in an open deal made for them

- Status: accepted
- Date: 2026-12-29
- Extends: [0097](0097-allowance.md) (allowance), [0148](0148-principal-is-told.md)

## Context
Since 0148 a principal sees what was bought with their money and can return it or complain after the deal is over. While the order was open they could only watch. If the representative was gone, nobody
could cancel the order, confirm that it had come or open a dispute, and the time for a dispute ran out.

## Decision
1. **The principal does in the deal whatever the side they paid for can do**: cancel, confirm, dispute, settle, meet the courier. They sign with the key of the role, which they already have (0148).
   The network needs nothing new.
2. **The representative can still act too.** Whoever is first counts; the network does not take the same step twice.
3. **The arbiter hears the principal** like the side itself: they are named in the signed deal (`principals`).
4. **The deposit for a dispute is the principal's own money**, and comes back to them. If a common device has bought with the money of a joint purse, it is from the purse by its rules.
5. **The principal cannot replace the key of the role**: the next secret stays with the representative.

## Consequences
- The same goes for the owner of a device: they need not wait for the device to be online.
- The representative's agent learns of every step from the network, as of its own.
- The other members of a purse still act only after the deal is over (0150). *(Changed by [0154](0154-purse-members-act-in-open-deals.md).)*
- If the representative has replaced the key of the role, the principal's copy signs nothing any more.
- A deal the principal was not told about cannot be acted in: they have no key. They see the sum as unexplained and can close the allowance.

## Rejected
- Separate rights for the principal in the payment plan: every sphere would need a second set of conditions for the same steps.
- The principal instead of the representative from the first step on: they may only want to confirm a delivery, and the rest stays with the helper.
