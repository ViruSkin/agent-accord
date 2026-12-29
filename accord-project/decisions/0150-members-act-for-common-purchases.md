# 0150. The members of a purse see what a common device has bought and act for it

- Status: accepted
- Date: 2026-12-29
- Extends: [0127](0127-joint-purse.md) (joint purse), [0148](0148-principal-is-told.md), [0149](0149-allowance-goes-back-to-whoever-paid.md)

## Context
A common device spends the money of a joint purse, but only the member who connected it was told what it had bought. The others saw one line in the account book: money given to the device. Only that
member could return the goods or complain: the deal names them and nobody else.

## Decision
1. **Every member is told.** The agent of the member who was told passes the deal on to the others at once: `bought` among the messages of the purse, with the keys of the sealed parts.
2. **Any of those who decide in the purse acts for it**: the ones who may change its members and rules. In a family these are the adults. A child sees the purchase, but cannot return it.
3. **The right is the key of the buyer's role.** They get it from the same agent, and only when the deal is over: in an open deal the key could cancel or accept the order.
   *(Changed by [0154](0154-purse-members-act-in-open-deals.md): at once, if they could have paid this sum alone.)*
4. **The holder of the key signs for their own did.** The shop and the arbiter check this signature by the key in the deal. They need to know nothing about the purse or its members, and the
   signature is of no use to anybody else.
5. **The money still goes only to the address in the deal**, which is the purse's.
6. **A claim is told to all members**, so that nobody makes a second one.

## Consequences
- The same goes for a representative who buys with an allowance out of a joint purse.
- What members buy themselves is as before: the others see the sum and the parties, not the goods.
- The arbiter's fee is paid by the member who complains, from their own money. *(Since [0151](0151-purse-pays-for-its-claim.md) it can be paid from the purse.)*
- If the agent of the member who connected the device is offline when the deal ends, the others get the key when it is back.
- In a purse decided by an assembly (0130) nobody gets the key: only the member who connected the device acts.
- Whoever joins the purse later does not see earlier purchases of devices.

## Rejected
- The list of members in the deal: the shop would learn who the family is.
- A power of attorney from each member to every other: many documents for what one key does.
- The key at once: any one member could cancel an order that is on its way.
