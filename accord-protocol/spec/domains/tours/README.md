# Sphere "group tours" — profile tours/v0

ADR 0088. Implementation: `accord-node/examples/tours/` (guide), `accord-agent/examples/tours/` (tourist),
registry — `accord-verifier/examples/tours-registry`, catalog — `accord-indexer/examples/tours-indexer`,
scenarios — `accord-e2e/test/tours.test.ts`, network — `accord-chain/test/group.test.ts`.

## Roles
- `tourist` — the payer: one seat is one deal.
- `guide` — an organization (a guide, a tour operator) with a passport bound in the network: opens groups.

There is no arbiter in v0.

## Catalog
Schema `tours`:
- `tour.guide` — the guide's card;
- `tour.trip` (key `code`) — name, meeting point `place`, start `starts_at`, `duration_min`, price per seat,
  thresholds `min`, `max`.

The catalog does NOT show taken seats: the network counts them.

## Trip and group
For each trip the guide opens a network group (`group.open`, section 12 §Groups) with `min`, `max` and `decide_at` —
before the start of the trip.

## Quote
The request is `{ trip: code }`. The response contains: `trip` (code, name, place, `starts_at`, `ends_at`, `decide_at`,
price, `min`, `max`), `group`, `hold`, `deal_key`, `pay_to`. The guide MUST NOT quote if the group is decided or the
number of seats (admitted plus held quotes) is already `max`. The agent MUST check the trip against the catalog and the
order of the times `now < decide_at ≤ starts_at < ends_at`.

## Plan
```
reached = group { id, reached }      failed = group { id, failed }
met     = cosigned { checked_in, by: guide, with: tourist, near: true }
payout → guide: all[reached, met]
refund_all: any[ failed,
                 all[fact cancelled by guide, not met],
                 all[fact cancel by tourist, not reached, not failed],
                 all[time at ends_at, not met] ]
```
The guide MUST accept only this plan (with the group and `ends_at` of its own quote).

## Fulfillment
1. The tourist locks a line to the guide for the price of a seat.
2. From the opening of the line the guide checks the amount and the currency and admits the deal to the group
   (`group.join`). An incorrect payment is not admitted — at the moment of the decision everything in such a deal goes
   back.
3. Before the decision the tourist MAY withdraw with the fact `cancel`: everything goes back, the seat is free.
4. At the moment of the decision the network records the outcome: `failed` — everyone gets their money back; `reached` —
   the trip takes place.
5. At the meeting point the guide and the tourist meet over the near channel and the guide writes `checked_in` with the
   proof — the guide is paid. Whoever has not come by `ends_at` gets their money back.
6. The guide MAY cancel the trip with the fact `cancelled` in each deal: the money goes back to everyone who has not met
   the guide yet.

## Deferred
A no-show penalty, a partial refund on late cancellation, age and equipment restrictions, moving to another group.
