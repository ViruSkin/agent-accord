# 0125. The "booking a master" sphere

- Status: accepted
- Date: 2026-12-28
- Extends: [0015](0015-domain-clinic.md) (clinic visits)

## Context
A haircut, nails, a massage: an everyday service with two everyday troubles. The client does not come and the master loses an hour; the salon puts another
master or moves the time, and the client's prepayment stays with it. A clinic visit has the same skeleton, but no free times, no several services in one
visit and no way to move a booking.

## Decision
1. **Profile `appointment/v0`**: a no-show fee from the client, a penalty deposit from the salon, a meeting at the desk, the final price not above the
   agreed one.
2. **Free times** are given on request for a set of services: only the masters who do all of them, only where the whole visit fits.
3. **A replaced master** is a fact of the salon in the network. After it the client may cancel for free at any moment before coming.
4. **A move** is a new booking that names the old one. When the salon has secured the new one, both sides release the old (`agree` on the fact `release`) and
   everything in it goes back. There is no moment when the client has neither booking.

## Consequences
- The core did not change: releasing by both sides was already in the condition language (spec 05).
- Between the new payment and the release the client's money is held for both bookings.
- Deferred: a visit of several masters at once, a queue for a time that becomes free, tips.
