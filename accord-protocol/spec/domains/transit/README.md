# Sphere "city transport" — profile transit/v0

ADR 0114. Metro, buses, trams with one daily maximum across all operators. Implementation: `accord-node/examples/transit/` (the city
network and a gate), `accord-agent/examples/transit/` (passenger), scenarios — `accord-e2e/test/transit.test.ts`.

## Roles
- `passenger` — the payer.
- `network` — the city network: issues tokens, marks used ones, sends the bill. Not to be confused with the Accord Network.
- `arbiter` — mandatory, drawn by the network from the common ones after a dispute (spec 06); not a role of the agreement.

An **operator** (metro, bus company) is not a role: its gates collect tokens.

## Day
A public record `transit.day` in the city network's journal, one per day:
`{ day, ends_at, key, currency, fare, day_max, rides, operators [did] }`. `key` — the public key of the day's tokens (section 09
§One-time tokens), `rides` — the size of a batch (up to 100). The agent MUST take the day from the journal itself and MUST refuse a quote
where it differs or if there are two records for one day: otherwise a separate key would mark the person.

## Quote and plan
Request `{ day }`. Response: `day` (the whole record), `plan { return_by, bill_by, claim_ms }`, arbiters, `deal_key`, `pay_to`;
`ends_at < return_by < bill_by`.
```
calm = all [billed by network, any [accepted by passenger, claim_ms after billed], not disputed]
payouts:
  0 → network  (day_max)  amount_from: ruling.fee | billed.fee   release: any [calm, ruling]
  1 → arbiter  from_deposits   release: ruling   cancel: calm
refund_all: all [time bill_by, not billed, not disputed]
dispute_event: disputed;  forfeit_from: ruling.forfeit
```

## Procedure
1. The passenger locks `day_max`. The city network posts the guarantee of the arbiter's fee — a sign that it has seen the payment.
2. `transit.tokens { agreement, blinded [rides] }` → `{ evaluated, proof }`: one batch per deal; a repeat of the same request gets the same
   answer, another request MUST be refused. The agent MUST verify the proof with the day's `key`.
3. A ride: the passenger's device gives the gate one token over the near channel. The operator asks `transit.ride { day, ride, token }`;
   the city network MUST check that the operator is on the list, the day has not ended and the token is its own and unused, and only
   then answer `{ ok }`. A repeat with the same `ride` from the same operator is the same ride. The gate opens only after the answer.
4. The end of the day: `transit.close { agreement, tokens }` — all the tokens for which a gate did not open. Answer
   `{ used, fee, spent [{ t, ride, keys }] }`: `used = rides − returned`, `fee = min(day_max, fare × used)`; `spent` — tokens that are not taken
   back, each with the operator's signed ride request. The fact `billed { day, fee }` with a hidden amount.
5. The agent MUST accept only a bill not above its own calculation; otherwise a dispute. Nothing returned by `return_by` — the city network bills for
   the whole batch.
6. Shares: after the day ends the money is divided by the number of tokens collected; the record `transit.split { day, rides { operator:
   count } }` is public.

The city network MUST NOT keep the time of a ride together with the deal and MUST NOT ask a gate for anything about the passenger.

## Deferred
A fare by distance or time, transfers, a weekly or monthly maximum, discounts by document, gates without a connection.
