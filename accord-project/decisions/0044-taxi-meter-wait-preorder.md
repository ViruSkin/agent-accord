# 0044. Meter, paid waiting and pre-orders in taxi

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0012](0012-domain-taxi.md) (taxi)

## Context
In taxi the price was fixed when ordering, and it was the price of exactly the route. But the passenger may come out
five minutes late, and the driver waits for free. One may want to ride by the meter when the route is not clear in
advance. Or order a car in the evening for six in the morning. What is needed is a charge that becomes known only at the
end, and a car that is not busy until the pickup time.

## Decision
1. **The amount is known at the end: a cap in the lock, the amount in the fact.** The cap is locked: the price plus the
   waiting limit, or by the meter 150% of the estimate. The car puts the total into the hidden field `fare` of the
   `dropped` fact. The network pays the car this amount and returns the rest to the passenger. This is the same
   technique as the return act in rental.
2. **Waiting is counted from the network's facts.** The time between `arrived` and `met` minus the free waiting — both
   parties get the same number. A no-show is moved back by the paid waiting limit.
3. **The passenger computes the mileage themselves, from their phone.** They do not trust the car's data. The tolerance
   is 10% for the difference between tracks. If it is more, there is no `ok`, and a dispute follows.
4. **A pre-order is an order with `at`.** The car stays free. It becomes busy by a one-shot trigger
   `preorder_lead_ms` before the pickup. The car does not take orders that would interfere with the pre-order.

## Consequences
- The core did not change: everything rests on the condition language (`amount_from` from a fact, `after`).
- Deferred: a fee for late cancellation of a pre-order, standing in traffic by the meter, shared rides, intercity trips.
