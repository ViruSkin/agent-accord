# Sphere "parking" — profile parking/v0

ADR 0109. Implementation: `accord-node/examples/parking/` (car park), `accord-agent/examples/parking/` (driver),
scenarios — `accord-e2e/test/parking.test.ts`.

## Roles
- `driver` — the driver (a person through an agent), the payer.
- `parking` — the car park (a node).
- `arbiter` — mandatory, drawn by the network from the common ones after a dispute (spec 06); not a role of the agreement.

## Tariff and bill
`tariff = { currency, free_ms, step_ms, per_step, day_ms, day_max }`.
```
fee(ms) = 0                                                                if ms ≤ free_ms
        = days · day_max + min(day_max, ceil(rest / step_ms) · per_step)   otherwise; days = floor(ms / day_ms), rest = remainder
cap     = fee(max_ms)
```

## Quote
Request `{ lot }`. Response: `lot, tariff, plan { hold_ms, max_ms, claim_ms }, cap`, arbiters, `deal_key`, `pay_to`. The
agent MUST compute `cap` itself. The tariff of the quote is valid until the end of the stay.

## Payment plan
```
entered, left = cosigned near this fact by parking with driver
calm     = all [entered, left, not disputed]
silent   = all [entered, after fact left claim_ms, not disputed]
overstay = all [entered, deadline hold_ms + max_ms, not fact left, not disputed]
payouts:
  0 → parking  (cap)  amount_from: ruling.fee | left.fee   release: any [calm, silent, overstay, ruling]
  1 → arbiter  from_deposits   release: ruling   cancel: any [calm, silent, overstay]
refund_all: all [not entered, not disputed, any [deadline hold_ms, cancel by driver]]
dispute_event: disputed;  forfeit_from: ruling.forfeit
```

## Procedure
1. The driver locks `cap`; the car park holds the space and posts the guarantee of the arbiter's fee.
2. Entry: the mark `{ kind: entry, lot, at }`, the fact `entered { about, act }` with a meeting.
3. Exit: the mark `{ kind: exit, lot, at, since, fee, sum }`, where `sum` is the opening of the amount hash; the fact
   `left { about, act, fee }`, where `about` covers the mark and the amount hash (spec 05, ADR 0107).
4. The driver's device confirms a mark only if: `at` is within a minute of its own clock, `since` is the time of the entry
   it confirmed, `fee` follows the tariff, `sum` opens to that amount.
5. If the exit is not confirmed, the car park writes `left` without a meeting; the agent checks the bill and opens a
   dispute if it does not match.
6. Before the permitted period ends, the agent warns the person by a one-shot trigger.

The message `parking.mark` is a mark waiting for confirmation; it is served only to the driver of the deal.

## Facts
`entered`, `left` (car park), `cancel` (driver), `disputed` (both parties), `ruling { fee }` (arbiter).

## Deferred
Search at an indexer, marks without internet, season passes, a stay longer than `max_ms`, damage to the car.
