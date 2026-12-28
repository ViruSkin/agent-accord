# 0088. The "group tours" sphere: the network checks the group threshold

- Status: accepted as a direction
- Date: 2026-12-16
- Extends: [0009](0009-accord-money-issuers.md) (shielded escrow), [0026](0026-meeting-over-near-channel.md) (meeting
  over the near channel)

## Context
A boat excursion, a mountain hike, a workshop for ten people take place only if a group has formed. Today:
- a tourist pays in advance, and if the group did not form, the money is returned "within 14 days" or a new date is
  offered;
- the guide does not know how many will really come and takes prepayment so as not to end up at a loss;
- "the group has formed" is the organizer's word: the tourist cannot check it.

One deal is one pair of parties. What is needed here is an outcome common to many deals, and it must not be decided by
one of the participants.

## Decision
1. **The network core has a threshold group** (spec 12 §Groups). The organizer opens a group with the `group.open`
   transaction — `min`, `max`, the decision moment `decide_at` — and admits deals whose plan refers to it (`group.join`).
   At the decision moment the network itself counts the deals that count (admitted, not refunded): at least `min` is
   `reached`, otherwise `failed`. It is decided not by the organizer and not by a node's timer but by the first block
   after `decide_at`.
2. **The plan conditions `group { id, outcome }` and `time { at }`** (spec 05). `reached` is only for a deal admitted to
   the group; for one not admitted, `failed`. `time.at` is a deadline common to many deals, unlike `deadline`, which
   counts from the lock. Both are one-time deadlines for a node trigger, not polling.
3. **The network sees neither participants nor amounts.** A line keeps the amount and currency inside the hash; the
   organizer checks the payment by the line's opening and only then admits it. If it did not admit an honest payment,
   that payment does not count and comes back by itself at the decision moment: a tourist cannot be cheated this way,
   one can only fail to form the group. Admitting a non-payment does not pay for the organizer: the threshold is met "on
   paper", but there is no money. The network sees the number admitted — that is the outcome itself.
4. **Backing out before the decision frees the place**: a refunded deal leaves the count, and `max` is measured over the
   deals that count.
5. **The "group tours" sphere, profile `tours/v0`** (`accord-protocol/spec/domains/tours`). Roles: tourist (payer) and
   guide (an organization with a passport linked in the network). One place is one deal. There is no arbiter in v0.
6. **The guide is paid on check-in**: the group formed and the guide met the tourist at the meeting place over the near
   channel. If the tourist did not come by the end of the tour, the money goes back. If the guide cancelled, it goes
   back to everyone not yet met. If fewer signed up, it goes back to everyone at the decision moment.
7. **Catalogue**: `tour.trip` with the start, price and thresholds; the catalogue has no places taken — the network
   counts them.

## Consequences
- The group threshold is a general mechanism of the core: it suits any case where a deal makes sense only if enough of
  them have gathered; a sphere only refers to the group in its plan.
- One can see how many deals an organizer has in a group, but not who they are or how much they paid.
- Deferred: a no-show penalty, partial refund on late cancellation, moving to another group.
