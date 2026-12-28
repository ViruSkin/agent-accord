# 0038. The "food delivery" sphere and atomicity of a composite order

- Status: accepted as a direction
- Date: 2026-12-04
- Closes an open question: atomicity of a composite order (spec 04)

## Context
A food order is often composite: dishes from two restaurants and one courier. The worst case is when only part of it
goes through: the sushi arrived but the hot dishes were never started because the kitchen is closed, or no courier was
found while the kitchens had already cooked everything and thrown it away. The deadlines are tight: there is no waiting
for a person's decision. Besides, some kitchens work without a food license.

Section 04 kept the question of a composite order's atomicity open "until there is experience from the spheres".

## Decision
1. **The "food delivery" sphere, profile `food/v0`** (`accord-protocol/spec/domains/food`): up to 3 kitchens and a
   courier in one order.
2. **Atomicity by confirmation** (spec 04 §Composite order):
   - one agreement with all the providers and one lock of the payment, with a line for each;
   - each confirms with an `accepted` fact; the order goes ahead when everyone has confirmed — this is decided by the
     order of facts in the network, identically for all parties;
   - until then nobody starts: the kitchens learn of the confirmation from a network event;
   - if not everyone has confirmed by the deadline, the money goes back in full;
   - after confirmation the parts live separately: a part that fell through is refunded, the rest is delivered. What has
     been cooked cannot be rolled back, so the boundary of atomicity is the start of fulfillment. The core introduces
     nothing new: facts, deadlines and the condition language already existed.
3. **Food license** — the claim `food_license` in the kitchen's passport; the buyer's agent checks it in the quote.
4. **A sealed bag**: the bag's hash is in the "picked up" and "handed over" facts; the buyer confirms the meeting for
   the bag of their kitchen with the ordered items.
5. **There is no arbiter in v0**: the amounts are small, and the buyer's protection is paying only for bags handed over.
   Quality disputes come later.

## Consequences
- The composite order rule suits commerce with several shops and trips made of several parts.
- Deferred: disputes over quality and missing items, the courier's guarantee for a lost bag, tips, a late delivery
  discount.
