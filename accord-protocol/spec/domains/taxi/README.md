# Profile `taxi` — a taxi ride (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0012-domain-taxi.md`.

The profile describes the **deal** — one ride. Cars and their availability are described by the schema of the taxi
indexer, the live part by the presence stream (§Presence).

## Roles

| Role | Who | Acts through |
|---|---|---|
| `passenger` | A person | Agent |
| `car` | A car. The owner is the driver (self-employed) or a fleet | The car's node |
| `arbiter` | An arbiter — the "court" for disputes about the ride; common to the parties, drawn by the network after a dispute; not a role of the agreement | The arbiter's node (`accord-arbiter`) |

The driver is not a role of the agreement but a **shift** (§Shift): who is driving the car now.

## Passports (section 09)
- **Car** — a passport of kind `vehicle` for the car's did. Recommended claims:
  - `plate` — registration plate;
  - `model`, `color`;
  - `taxi_permit` — taxi permit;
  - `inspection_until` — roadworthiness inspection;
  - `anchor` — an anchor by VIN;
  - `autonomous` — autopilot approval, if there is one.
- **Driver** — a person's passport. Recommended claims:
  - `taxi_driver` — permission to drive a taxi;
  - `anchor` — a pseudonym derived from a document that is issued once in a lifetime (§Anchor).
- **Medical check** — a short-lived passport of a person for one shift: `medical_ok`. The passport expires at the end of
  the shift.
- **Passenger** — a person's passport. The car MAY require disclosure of `human` only. The driver does not need the name.

## Anchor
- `anchor = OPRF(K_taxi, country ‖ document number)` (spec 09 §Reputation anchor). `K_taxi` is the sphere's private key
  held by the accreditor. Having checked the document, the verifier obtains the pseudonym from the accreditor without
  showing it the number.
- One person has one pseudonym at all verifiers of the sphere. In another sphere the pseudonym is different.
- The agent SHOULD compute the driver's reputation by the anchor from the shifts, and the car's by the anchor from its
  passport, not by the did.

## Shift
- A shift is the driver's statement signed with the driver's key:
  `{ car: <car did>, driver: <driver did>, from, until, credentials: [{ credential, disclosures }], sig }`,
  signature over `"accord/taxi-shift/v0\n"` ‖ JCS(without `sig`).
- `taxi_driver`, `anchor` and, from the medical check, `medical_ok` are disclosed. The shift ends no later than the
  medical check expires.
- The car MUST attach a valid shift to every quote. The agent MUST check:
  - the driver's signature;
  - the driver's passports and their expiry;
  - that the shift is for this car and is in effect now.
- A car with `autonomous` has no shift.

## Presence
The car keeps a persistent connection (section 10, WebSocket) to the taxi indexer:
- **presence** — the subscription `taxi.presence` `{ url, cell, status: free | busy, class, seats, vehicle }` opens the
  stream; changes are sent as `taxi.presence.update` (reply `taxi.ok`) when the area (`cell`) or the status changes.
  There are no periodic messages. If the connection is closed, the car is gone;
- `cell` is a grid cell, coarse, about a kilometre. Only the car's passenger sees its exact place, and only
  after the agreement;
- the indexer forwards **ride requests** (`taxi.order`, over the presence stream) from the car's cell and the
  neighbouring ones to the car, and the cars' **responses** to the passenger.

## Scenario
1. **Ride request.** The passenger's agent sends the taxi indexer `taxi.request`:
   - `pickup` and `dropoff` — coarse points, the exact address is not sent;
   - `route` — `{ distance_m, duration_s }`, the agent computes the route;
   - `mode` — `tariff`, `bid` or `meter` (by the meter); with `bid` — `offer`, the passenger's price;
   - `class`, `seats`, `expires_at`;
   - `at` — the pickup time for a pre-order (§Pre-order).
2. **Responses.** The indexer forwards the ride request to free cars nearby. A car replies to the indexer with
   `taxi.bid` `{ request, bid }`, where `bid` is an envelope from the car to the passenger
   `{ request, eta_s, distance_m, class, fare }` and `fare` is the price sealed for the passenger and the car. Having
   chosen a response, the agent requests a quote from the car (`node.quote.request` `{ request }`). The response and the
   quote contain:
   - `price` — the final amount. With a tariff — by the car's tariff for `route.distance_m`; with haggling —
     the passenger's `offer` or the car's own price;
   - `eta_s` — the **pickup ETA**, a commitment;
   - `shift`, `deal_key`, `pay_to`, the address of the car's node.

   The price is sealed for the passenger and the car, the indexer does not see it. Responses reach the passenger
   as a stream at the moment they are made.
3. **Choice.** The person chooses together with their agent: by price, pickup ETA, reputation. There is no "first come,
   first served" order.
4. **Agreement** — directly with the car's node. The exact pickup and destination addresses are sealed for the car.
   The payment is locked at once.
5. **Arrival of the car.** The car sends `arrived`. From this moment the free waiting time `free_wait_ms` runs.
   The passenger MAY contest the arrival with the fact `not_here`: the car is not there.
6. **Boarding** — the fact `met` with a **meeting proof** (§Meeting proof).
7. **Drop-off** — the fact `dropped` from the car. The passenger confirms (`ok`) or stays silent — the payout
   happens after `confirm_ms`. If the passenger disagrees — `disputed`.
8. **Reviews** — by closure certificate, about the car; the review contains the driver's shift.

## Payment (plan `taxi/v0`)
- **Fare** — the passenger locks `price` in favor of the car. Payout: after `dropped` and `ok`, or
  after `dropped` and `confirm_ms` without `disputed`.
- **Lateness.** By the deadline `eta_s` plus the grace period `grace_ms` there is neither `arrived` nor `met`. Then
  everything is returned to the passenger, and the penalty `late_fee` goes to the passenger from the car's deposit.
- **Contested arrival.** The passenger sent `not_here` and there is no `met` — everything is returned to both parties,
  without charges (in v0, without an arbiter).
- **No-show.** `arrived` came in time and was not contested, but there is no `met` within `free_wait_ms`. Then the fare
  is returned to the passenger, and `no_show_fee` goes to the car from the passenger's deposit. The fee is small and has
  a ceiling set by the profile.
- **Cancellation** by the passenger before `arrived` is free in v0, everything is returned.
- Both parties make their deposits right after the payment is locked. Each party checks the other's deposit itself,
  as in `commerce/v1`.
- **Arbiter.** In the quote the car names the arbiters it accepts (`arbiters`) and the fee ceiling (`arbiter_fee_cap`).
  The passenger takes those in common with their own list and their fee quotes for this price; eligible are those whose
  fee is not greater than the ceilings of both parties; they make up the lot (spec 06). The quotes of
  all common arbiters are attached to the agreement — the car checks the lot itself.
- With an arbiter, the ruling `ruling` releases any payout: the amounts come from the ruling's fields `car`, `late_fee`,
  `no_show_fee` (not specified — not paid). The arbiter's fee comes from the deposits: the car posts the guarantee at
  once, the passenger when opening a dispute (`disputed`). The loser pays (`forfeit`), the others' deposits are
  returned. Without a dispute the fee is cancelled.
- In v0 a contested arrival (`not_here`) is resolved without an arbiter: everything is returned to both parties.

## Paid waiting
- The car MAY charge for waiting beyond the free time. The terms are in the sealed price:
  `wait { step_ms, per_step, max_ms }`. Only `paid_wait_ms` (= `max_ms`) is open in the quote; the plan needs it.
- The ceiling `cap` = price + `per_step × ⌈max_ms / step_ms⌉` is locked. A no-show occurs after
  `free_wait_ms + paid_wait_ms`.
- The charge = `per_step × ⌈excess / step_ms⌉`, where "excess" is the time from the fact `arrived` to the fact `met`
  minus `free_wait_ms`, not more than `max_ms`. Both parties compute it identically from the times of the facts in the
  network.
- The amount is in the fact `dropped`, the hidden field `fare` (openings go to both parties). `fare` goes to the car,
  the remainder to the passenger. The passenger's agent MUST check `fare` against its own calculation before `ok`. If
  they do not match, there is a dispute.

## Meter
- A ride request with `mode: meter`: the car gives an estimate by its tariff for the requested route. The sealed price
  contains the tariff `tariff { base, per_km, min }`, the quote has `meter: true`.
- 150% of the estimate is locked (plus the paid waiting limit, if there is one).
- At drop-off the car puts into `dropped` the open mileage `distance_m` and the hidden amount `fare` by the tariff for
  the mileage.
- The passenger's agent computes the mileage from its own track (the phone), not from the car's data. It accepts a bill
  of no more than 110% of the tariff for its own mileage plus waiting. If the bill is higher, it does not confirm, and a
  dispute follows.
- In the plan, as with paid waiting, the amount of the payout to the car is taken from `dropped.fare`, and with an
  arbiter, first from its ruling.

## Pre-order
- A ride request with `at` — a pickup time in the future. The indexer sends it to cars nearby like an ordinary one. The
  pickup ETA in the car's response is the time until `at`. The plan is the same: lateness is counted from the lock, that
  is, against `at` plus the grace period.
- After the agreement the car stays free. `preorder_lead_ms` before pickup a one-shot trigger fires and the car
  becomes busy. There is no polling.
- The car MUST NOT take ride requests that it cannot complete before the pre-order, nor pre-orders that overlap.
- Cancellation before `arrived` is free, as usual.

## Where the car is
- After the agreement the passenger MAY subscribe to the car's stream `taxi.track` (`{ agreement }`): at once — where
  it is now, then — on every movement (`taxi.position`). The car MUST refuse everyone except the passenger
  of this ride. The taxi indexer does not know the exact place, only the cell.

## Driver's reputation
- A review of a ride is about the role `car`; it contains the car's quote with the driver's shift. The taxi indexer SHOULD
  store copies both by the car's anchor and by the driver's anchor from the shift.
- The agent computes the driver's reputation by the driver's anchor: reviews of all cars on which this driver was on
  shift; it checks the link itself by the shift in the quote.

## Meeting proof
- The token is a signature by the passenger's role key in this deal over
  `{ escrow, nonce, at, challenge, peer }`, where `nonce` is random and `at` is no older than a couple of minutes.
- It is passed **over the near channel** (Bluetooth LE, NFC; 05 §Meeting over the near channel, ADR 0026). The car
  challenges the passenger's phone, the passenger sees "the car for your ride is nearby" and confirms. The token is
  signed over the car's challenge and only for the key of its role. In the plan it is `cosigned` with `near: true`: a
  string or a picture will not do.
- The car puts the token into the fact `met`. The network MUST check the signature with the passenger's key from the plan:
  the condition "a fact with the other party's signature".
- The format is common to all spheres: in the same way a courier obtains "delivered" with the recipient's signature.

## Who sees what
| What | Passenger | Car | Taxi indexer | Network |
|---|---|---|---|---|
| Coarse points and route of the ride request | ✓ | ✓ (cars nearby) | ✓ | — |
| Exact addresses | ✓ | ✓ (the chosen one) | — | — |
| Price | ✓ | ✓ | — | hash |
| Where the car is now | ✓ (after the agreement) | ✓ | cell | — |
| Driver's name | — | — | — | — |
| Driver's anchor | ✓ | ✓ | ✓ | — |

## Deferred
- Shared rides, intercity rides.
- A fee for late cancellation of a pre-order, delays en route by the meter (standing in traffic).
- Passenger insurance.
- Checking that the person at the wheel is the one in the shift.
