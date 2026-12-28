# 0108. The "item repair and dry cleaning" sphere

- Status: accepted
- Date: 2026-12-28
- Extends: [0013](0013-domain-rental.md) (acts bound to a meeting), [0036](0036-domain-works.md)

## Context
A person gives their item to strangers: shoes, a watch, a phone, a dress. This is not "contract works" (there the
technician comes to you and the price is known in advance) and not rental (there the client has someone else's item, not
the other way round). The usual troubles:
- the item was lost or damaged, and liability is "within the cost of the service";
- the price went up after the inspection, and the item is already with them;
- the receipt is lost, so the item is not given back;
- there is no way to prove whether a scratch was already there or appeared later.

## Decision
1. **The "item repair" sphere, profile `repair/v0`** (`accord-protocol/spec/domains/repair`). Roles: client, workshop,
   arbiter. Dry cleaning is the same deal.
2. **The workshop answers for the item with money.** The client names the item's declared value, and the workshop agrees
   or not. Before the handover it locks this amount in the deal; until the deposit is there, the agent does not hand
   over the item.
3. **The price comes after the inspection but does not exceed the limit.** The limit is locked in advance. The workshop
   signs the digest of the estimate and the person decides: if they agree, the work is done at this price; if not, they
   take the item and pay only for the inspection.
4. **Handover and return are meetings on an act** with photos and defects. There is no receipt: the item is given to the
   client's device.
5. **"Ready" names the amount, and the agent checks it at that same moment** against the agreed one. If it is different,
   there is a dispute at once and the money stands still.
6. **Deadlines carry the deal to the end by themselves.** Not returned and not done by the deadline: the item's value
   goes to the client. Ready but not picked up: the work is paid, and the item stays in storage. Picked up and silent:
   settlement after the objection period.

## Consequences
- The core did not change for the sake of the sphere. But two general holes were found while working through it:
  [0106](0106-amount-named-once.md) and [0107](0107-sums-in-meeting.md).
- Deferred: finding workshops through an indexer, handover through a courier, prepayment for parts, a warranty on the
  work, selling an unclaimed item.
