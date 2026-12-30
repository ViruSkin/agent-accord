# Sphere "parcels" — profile parcel/v0

ADR 0113. Post, couriers, parcel lockers: a parcel from one person to another. Implementation: `accord-node/examples/parcel/` (a
holder), `accord-agent/examples/parcel/` (sender and recipient), scenarios — `accord-e2e/test/parcel.test.ts`.

## Roles
- `sender` — gives the parcel; the payer and the author of the offer.
- `leg_1` … `leg_n`, `n` from 1 to 3 — the holders in order: a courier, a sorting line, a parcel locker (a device with its own key).
- `recipient` — another person; pays nothing. With `plan.paid_by: "recipient"` it is the other way round: the recipient has the parcel collected, makes the offer and pays, the sender only gives it (§Paid by the recipient).
- `arbiter` — mandatory, drawn by the network after a dispute from the ones common to the sender and all the legs (spec 06); not a role of the agreement.

All the parties are different participants.

## Quotes
- A leg: request `{ from, to, weight_g, value }`, response — the same and `fare, currency, hold_ms, storage_ms, claim_ms`, arbiters,
  `deal_key`, `pay_to`. `hold_ms` — the longest time from taking the parcel to handing it on.
- The recipient: request `{ weight_g }`, response `{ expects { weight_g }, deal_key }`. The agent MUST refuse a sender the
  person does not expect a parcel from.

The terms: `parcel { weight_g, value }, plan { pickup_ms, legs [hold_ms], storage_ms, claim_ms, paid_by? }, urls, door?, payment`. `door` — the
address at the door, sealed for the last leg only. A leg MUST check that the legs make one way (`to` of one is `from` of the next)
with the same weight and value.

## Payment plan
```
hands      = sender, leg_1 … leg_n, recipient
passed(i)  = cosigned near passed by hands[i] with hands[i+1]
returned   = cosigned near returned by leg_n with sender
settled(x) = all [x, claim_ms after x, not disputed]           accepted by recipient (sender) — at once
idle       = all [passed(n−1), ready by leg_n, storage_ms after ready, not passed(n), not returned, not disputed]
ended      = any [settled(passed(n)), settled(returned), idle]
done(k)    = settled(passed(k)) for k < n;  ended for k = n
lost(k)    = all [passed(k−1), hold_ms(k) after passed by hands[k−1], not passed(k), not disputed]
             for k = n also: not ready, not returned
payouts:
  fare k   → leg_k                      release: any [done(k), ruling]   cancel: any lost(1..k)
  value k  → sender  from_deposit leg_k   release: any [lost(k), ruling]   cancel: any [done(k), lost(1..k−1)]
  last     → arbiter from_deposits      release: ruling   cancel: any [ended, any lost]
refund_all: all [not passed(0), not disputed, any [deadline pickup_ms, cancel by sender]]
disputed: a fact by any of the hands;  amounts of a ruling: fare_1…, value_1…
```

## Paid by the recipient
`paid_by: "recipient"` (ADR 0167). The hands and the acts are the same. In the plan the payer, the receiver of `value k` and the author of `cancel` are `recipient`.
The sender's quote: request `{ weight_g, as: "sender" }`, response `{ expects { weight_g }, as: "sender", deal_key }`; the sender MUST refuse whoever it has nothing for. A leg deposits the value to the payer. Any other value of `paid_by` is an error.

## Hand-over
1. After the payment each leg MUST deposit the declared value and the guarantee of the arbiter's fee. The sender's agent MUST NOT
   give the parcel away before all the values are in place.
2. The giver draws up the act `{ parcel, from, to, seal, weight_g, defects, at }` (`parcel` — the agreement id, `from` and `to` — roles)
   and sends it to the taker with `parcel.act { agreement, act }`.
3. The taker MUST compare the act with the parcel and MUST NOT sign if they differ, or if the giver has already recorded a hand-over: the
   taker's time runs from the giver's fact. The signature is a meeting with `about = hashId(act)`; the giver submits the fact
   `passed { about, cosign }`.
4. The last leg waiting for the recipient (a locker) submits `ready`. A courier at the door does without it.
5. A return: the last leg draws up the act to `sender`, the sender collects it with `parcel.act { agreement }`; the fact `returned`.
6. `parcel.act { agreement }` from a party returns the leg's acts `{ in, out }`: evidence is compared with the hashes in the network.
7. A defect in an act — the sender disputes within `claim_ms`: by the acts it is seen between which hands it appeared.

## Deferred
A deposit only while holding, insurance instead of a deposit, sending back the same way, several
parcels, dimensions, dangerous contents.
