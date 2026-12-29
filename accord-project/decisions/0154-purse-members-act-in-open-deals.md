# 0154. Members of a purse act in an open deal made with its money

- Status: accepted
- Date: 2026-12-29
- Changes: [0150](0150-members-act-for-common-purchases.md) (the key only after the deal), [0152](0152-principal-acts-in-an-open-deal.md)

## Context
A common device orders with the money of a joint purse. While the order was open, only the member who had connected the device could act: the others got the key of the deal when it was over. If that
member was away and the order did not come, nobody could open a dispute in time. 0150 kept the key back because in an open deal it can cancel or accept the order.

## Decision
1. **Those who decide in the purse get the key at once if they could have paid this sum alone** by its rules. Whoever may spend this money without asking may also decide about the order it was spent on:
   the key gives them nothing they did not have.
2. **The others who decide get it when the deal is over**, as before. Those who do not decide, a child for instance, never do.
3. **The arbiter hears a member by the signature with the key of the role** (`acting`), in a dispute, in statements and in the subscription to the case.
4. **The deposit for a dispute is from the purse** by its rules, and comes back to it.
5. **A representative acts by the latest power of attorney that has not been revoked.** Before, a device connected again after a revocation went on showing the old one, and was refused.

## Consequences
- In a purse decided by an assembly still only the member who connected the device acts.
- If two members act at once, the first step counts: the network does not take the same one twice.

## Rejected
- The key at once for everybody who decides: where the rules want two votes for such a sum, one member could settle with the seller alone.
- A vote of the members for every step: the term of a dispute would run out while they are asked.
