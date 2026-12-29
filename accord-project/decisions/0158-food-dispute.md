# 0158. A dispute about a food order

- Status: accepted
- Date: 2026-12-29
- Extends: [0038](0038-domain-food.md), [0122](0122-arbiter-drawn-after-dispute.md)

## Context
A delivered bag was paid for at once. If something was missing, wrong or spoiled, the buyer had nobody to turn to.

## Decision
1. **An order may have an arbiter**: one of those common to the buyer, all the kitchens and the courier. Without a common one the order goes as before.
2. **A delivered bag is paid for after a short time without objections** (30 minutes by default), or at once if the buyer says that everything is right: about the whole order, one kitchen's bag or the courier.
3. **A dispute stops only what is still open.** Kitchens and the courier the buyer has accepted are paid and have nothing to do with it.
4. **The ruling names an amount for each**: every kitchen, the courier, the late delivery discount. The rest returns to the buyer.
5. **Everybody deposits the arbiter's fee before confirming the order**; the losing side pays it, the others get theirs back.

## Consequences
- The kitchens and the courier wait for their money a little longer, unless the buyer confirms.
- A lost bag: the kitchen that gave it away is paid, the courier is not. The courier's guarantee for its price is deferred.

## Rejected
- One dispute per bag: several arbiters and several fees over one dinner.
