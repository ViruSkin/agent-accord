# Sphere "repair of belongings and dry cleaning" — profile repair/v0

ADR 0108. Implementation: `accord-node/examples/repair/` (workshop), `accord-agent/examples/repair/` (customer),
scenarios — `accord-e2e/test/repair.test.ts`.

## Roles
- `customer` — the customer (a person through an agent), the payer.
- `workshop` — a workshop or a dry cleaner (a node), answers for the item with a deposit.
- `arbiter` — mandatory, drawn by the network from the common ones after a dispute (spec 06); not a role of the agreement.

## Quote
Request `{ item, work, value }`: the item, what to do, its declared value. Response: `item, work, limit` (the price
limit), `inspection` (the inspection fee, not more than `limit`), `value`,
`plan { handover_ms, return_ms, pickup_ms, claim_ms }`, arbiters, `deal_key`, `pay_to`. The workshop MAY refuse an item
or a job.

## Payment plan
```
handed, returned = cosigned near this fact by workshop with customer
accepted = all [returned, fact accepted by customer, not disputed]
silent   = all [returned, after returned claim_ms, not disputed]
idle     = all [handed, ready, after ready pickup_ms, not returned, not disputed]
lost     = all [handed, deadline return_ms, not returned, not ready, not disputed]
payouts:
  0 → workshop  amount_from: ruling.price | ready.price   release: any [ready and (accepted or silent), idle, ruling]
                cancel: any [lost, (accepted or silent) without ready]
  1 → customer  from the deposit of workshop (value)  amount_from: ruling.value   release: any [lost, ruling]   cancel: any [accepted, silent, idle]
  2 → arbiter   from_deposits   release: ruling   cancel: any [accepted, silent, idle, lost]
refund_all: all [not handed, not disputed, any [deadline handover_ms, cancel by customer, cancel by workshop]]
dispute_event: disputed;  forfeit_from: ruling.forfeit
```

## Procedure
1. The customer locks `limit`. The workshop makes the deposit `value` to the customer and posts the guarantee of the
   arbiter's fee.
2. Handover: the act `{ kind: handover, item, photos, defects, at }`, the fact `handed { about }` with a meeting. The
   agent MUST NOT confirm the handover until there is a deposit `value` to the customer's address.
3. The estimate `{ work, price, ready_by }`, `price ≤ limit`; the fact `estimate { about }` is its digest. The customer
   answers with the fact `decided { about, ok }`. Without consent the workshop MUST NOT start the work.
4. The fact `ready { price }` (hidden, the opening goes to the customer): the estimate's `price` if `ok = true`,
   otherwise `inspection`. The agent MUST check the amount on the event and, if it does not match (or there is no
   opening), open a dispute at once.
5. Return: the act `{ kind: return, item, photos, defects, done, at }`, the fact `returned { about }` with a meeting.
   The customer submits `accepted` or stays silent until `claim_ms`; if the item is damaged — `disputed`.
6. After `idle` the workshop MUST keep the item and give it to the customer on demand.

Messages: `repair.act` — the act waiting for a signature, and the acceptance act; `repair.estimate` — the estimate. They
are served only to the customer of the deal.

## Facts
`handed`, `estimate`, `ready`, `returned` (workshop), `decided`, `accepted` (customer), `cancel`, `disputed` (both
parties), `ruling { price, value }` (arbiter).

## Deferred
Search at an indexer, handover through a courier, prepayment for parts, warranty on the work, unclaimed items.
