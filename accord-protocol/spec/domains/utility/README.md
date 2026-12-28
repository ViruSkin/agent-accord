# Sphere "utilities" — profile utility/v0

ADR 0103. Implementation: `accord-node/examples/utility/` (supplier), `accord-agent/examples/utility/` (subscriber),
scenarios — `accord-e2e/test/utility.test.ts`.

## Roles
- `subscriber` — the subscriber (a person through an agent), the payer: the contract deposit, payments per period.
- `supplier` — the utility supplier (electricity, water, gas, heat) at a metering point.
- `arbiter` — mandatory, drawn by the network from the common ones after a dispute (spec 06); not a role of the agreement (as in `lease/v0`).

## Documents
- **Tariff** `utility.tariff` — the regulator's document for the supplier (the holder is the supplier). Fields: `resource`
  (`power | water | gas | heat`), `zone`, `unit`, `per_unit` (the price of a unit), `fixed` (the fee per period), `norm`
  (units per period by the consumption norm), `currency`. The signer MUST be an organization with the claim
  `tariff_regulator`.
- **Meter verification** `utility.meter` — a laboratory's document for the utility meter (the holder is the subscriber).
  Fields: `meter` (the meter's key), `resource`, `point` (the metering point), `serial`. The verification is valid until
  the document's `expires_at`. The signer MUST be an organization with the claim `metrology_lab`.

## Reading
Signed by the utility meter itself with its key `meter`:
```
reading = { meter, seq, value, at, sig },  sig = Sign(meter, "accord/utility-reading/v0\n" ‖ canon({ meter, seq, value, at }))
```
`value` is the running total in tariff units, `seq` grows with every reading. A reading is **trusted** if it is
signed by the meter of the contract and `at` is not later than the end of the verification.

## Bill for a period
```
bill = { fixed, units, by, per_unit, total = fixed + units · per_unit }
units = value − base.value, by = meter   if the reading is trusted, base exists, seq > base.seq and value ≥ base.value
units = norm,               by = norm    otherwise
```
`base` is the last accepted reading: after a period is paid, it becomes the reading of that period if the reading is
trusted, otherwise `null` (the consumption norm applies until a new verification). A new verification after a gap (the
old one expired before the reading) resets `base`.

## Quotes
- Contract — the request `{ point, meter: <verification>, reading }`. The supplier MUST check the verification (the
  laboratory, the holder is the author of the request, the resource, the point), that the reading is signed by this
  meter and was taken just now. Response: `resource, zone, point, from, timing { connect_ms, period_ms, claim_ms },
  tariff` (a presentation of the tariff), `meter,
  until` (the verification expiry), `base` (the reading from the request), `deposit` (two periods by the consumption norm: `2
  · (fixed + norm · per_unit)`), arbiters, `deal_key`, `pay_to`.
- Payment for period k — the request `{ utility, period: k, reading [, meter: <new verification>] }`. The period is the
  next unpaid one, the reading is not earlier than the end of the period `from + (k+1)·period_ms`. Response:
  `utility, period, reading`, `tariff` (the one in force now), `bill`, `deal_key`, `pay_to`.

The subscriber's agent MUST check the tariff (the regulator's signature, the resource, the zone, that it is in force)
and compute `bill` itself; it MUST NOT pay any other amount.

## Payment plan
```
connected = fact connected by supplier
disputed  = any [disputed by subscriber, disputed by supplier]
calm      = all [fact final by supplier, fact final_ok by subscriber, not disputed]
silent    = all [fact final by supplier, after final claim_ms, not disputed]
payouts:
  0 → supplier  (the subscriber's line — deposit)  amount_from: ruling.debt | final.debt   release: any [calm, silent, ruling]
  1 → arbiter   from_deposits                                                              release: ruling   cancel: any [calm, silent]
refund_all: all [not connected, not disputed, any [deadline connect_ms, fact cancel by subscriber]]
dispute_event: disputed;  forfeit_from: ruling.forfeit
```
A payment for a period is a separate deal `{ utility, period }`: one immediate payout to the supplier (`deadline 0`).

## Procedure
1. The subscriber locks the deposit; the supplier posts the guarantee of the arbiter's fee and writes the fact
   `connected`.
2. At the end of each period the subscriber's agent — by a one-shot trigger — takes a reading from the meter, asks for a
   bill, checks it and pays. The end of the verification is also a one-shot trigger: the person is told at once.
3. End: the subscriber sends `utility.close { agreement, reading }`. The supplier writes the fact `final { unpaid }`
   with the hidden amount `debt` (opened to both parties): `fixed · unpaid` plus the consumption since `base` by the
   reading (if the reading is not trusted, `norm · unpaid`), where `unpaid` is the number of started unpaid periods. The
   agent checks: if it matches — `final_ok`, if not — `disputed` and a case before the arbiter.

## Facts
`connected` (supplier), `final` (supplier, hidden field `debt`), `final_ok` (subscriber), `disputed`, `cancel`
(subscriber), `ruling` (arbiter).

## Deferred
Supply interruptions and recalculation, restricting supply for debt, building-wide meters, time-of-day zones, a change
of tenant in the middle of a period, laboratory testing of a faulty meter in a dispute.
