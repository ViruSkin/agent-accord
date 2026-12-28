# Sphere "travel" — profile travel/v0

ADR 0112. Flights, trains, coaches: a seat on a scheduled trip. Implementation: `accord-node/examples/travel/` (carrier and
station), `accord-agent/examples/travel/` (passenger), scenarios — `accord-e2e/test/travel.test.ts`.

## Roles
- `passenger` — the payer: one seat on one trip is one deal.
- `carrier` — an organization that runs the trip.
- `arbiter` — mandatory, drawn by the network from the common ones after a dispute (spec 06); not a role of the agreement.

A **station** (an airport, a railway or coach station) is not a role. It is an organization whose passport carries the claim
`station` — its code. It SHOULD bind its passport to the network, so that its limit is enough for its board.

## Station calls
A call is `{ trip, station, what: departure | arrival, at }`, where `at` is the time by the timetable (ISO). The station posts
a common fact (section 12 §Common facts) with the topic `hashId({ posted: { travel: call } })` and the values:
- `{ late_min }` — whole minutes of lateness, 0 if on time or early;
- `{ cancelled: 1 }` — the trip did not leave (at the departure) or did not reach this station (at the arrival); `late_min` MUST NOT be
  posted together with it.

A station MUST post only what has already happened: a posted fact is not corrected.

## Quote
Request `{ trip, after? }`; `after` is the arrival call of the previous leg, on any carrier. Response:
`trip, fare, currency, tiers [{ late_min, amount }], salt, plan, stations { code: passport }`, arbiters, `deal_key`, `pay_to`.
- `tiers` — up to 3 compensation steps, `late_min` increases; the steps add up.
- `plan { departure { by, call }, arrival { by, call }, refund_late_min, tiers [late_min], cancel_until, deposit_ms, claim_ms,
  silent_at, commit, connection? { by, call, max_late_min } }`; `commit` is the hidden condition of the deposit for the sum
  of the steps (ADR 0087).
- The carrier MUST offer a connection only if `after` arrives at the departure station with enough time to change;
  `max_late_min` is what is left of the gap. The poster of the connection is the same station.

The agent MUST check: the trip, both stations and the times; the passport of each station and its `station` claim; that no
station is the carrier; `commit`; that the connection is exactly the one it asked for.

## Payment plan
```
boarded   = cosigned near boarded by carrier with passenger
cancelled = any [departure.cancelled ≥ 1, arrival.cancelled ≥ 1]
calm      = all [arrival.late_min posted claim_ms ago, not cancelled, not disputed]
silent    = all [time silent_at, not arrival.late_min, not cancelled, not disputed]
payouts:
  0      → carrier    (fare)              release: any [calm, all [silent, boarded], ruling]   cancel: cancelled
  1 + i  → passenger  from_deposit carrier  release: any [cancelled, all [boarded, arrival.late_min ≥ tiers[i]], ruling]   cancel: any [calm, silent]
  last   → arbiter    from_deposits       release: ruling   cancel: any [calm, silent, all [cancelled, not disputed]]
refund_all: any [
  all [cancel by passenger, not time cancel_until, not boarded],
  all [deadline deposit_ms, not deposited carrier commit, not boarded]      (if there are steps),
  all [departure.late_min ≥ refund_late_min, not boarded],
  all [any [connection.late_min > max_late_min, connection.cancelled ≥ 1], not boarded]   (if there is a connection),
  all [silent, not boarded],
  refund by carrier ]
dispute_event: disputed;  forfeit_from: ruling.forfeit;  amounts of a ruling: fare, comp_0…
```

## Procedure
1. The passenger locks the fare. The carrier deposits the compensation steps and the guarantee of the arbiter's fee at once.
   The agent MUST check the amount of each step and cancel the trip if one is wrong.
2. Boarding: a meeting at the door, `about = hashId({ boarding: { trip, station, at } })`, the fact `boarded`.
3. The stations post the departure and the arrival. Compensation arrives immediately, the fare — after `claim_ms`.
4. A missed connection: the fare of the next leg comes back; the agent books another trip within what the person allowed.
5. Not let on board, or the boarding was not recorded: `disputed` within `claim_ms` after the arrival, the arbiter decides.

## Deferred
Tickets with a name and border documents, luggage, seat choice, moving to another trip of the carrier, a trip catalogue.
