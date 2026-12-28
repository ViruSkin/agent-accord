# Sphere "booking a master" — profile appointment/v0

ADR 0125. A haircut, nails, a massage. Implementation: `accord-node/examples/appointment/` (salon), `accord-agent/examples/appointment/` (client), scenarios —
`accord-e2e/test/appointment.test.ts`.

## Roles
`client` — the payer; `salon`; `arbiter` — mandatory, drawn by the network after a dispute (spec 06).

## Free times and the quote
- `appointment.slots { services, from, to, master? }` → `{ slots: [{ at, master }] }`: only masters who do all the services.
- Quote `{ services, at, master?, instead_of? }` → `services`, `master`, `at`, `duration_ms`, `price { price, no_show_fee, penalty }` (sealed), `plan { cancel_free_ms, arrive_ms, serve_ms,
  confirm_ms }`, `instead_of?`, arbiters, `deal_key`, `pay_to`, `pay_by`.

## Plan (payer — client)
```
arrived = cosigned arrived by salon with client, near
done    = arrived ∧ served ∧ (received by client ∨ confirm_ms after served ∧ not disputed)
no_show = deadline arrive_ms ∧ not arrived ∧ not cancelled by salon
fault   = cancelled by salon ∧ not arrived  ∨  deadline serve_ms ∧ arrived ∧ not served ∧ not disputed
payouts:
  0 price   → salon    amount_from: ruling.price | served.price    release: done ∨ ruling      cancel: no_show ∨ fault
  1 no_show → salon    amount_from: ruling.no_show                 release: no_show ∨ ruling   cancel: arrived ∨ cancelled by salon
  2 penalty → client   from_deposit: salon  amount_from: ruling.penalty   release: fault ∨ ruling   cancel: done ∨ no_show
  3 arbiter → arbiter  from_deposits   release: ruling   cancel: done ∨ no_show ∨ fault
refund_all (all before arrived): cancel before cancel_free_ms  ∨  cancel ∧ replaced by salon  ∨  agree release by [client, salon]
dispute_event: disputed by client;   forfeit_from: ruling.forfeit
```
The salon deposits the penalty and the guarantee of the arbiter's fee when it sees the client's payment in full. `served.price` is not above the agreed price.

## A replaced master, a move
- `replaced { master }` by the salon: the client's agent MUST tell the person at once; from then on `cancel` is free.
- A move: a new booking with `instead_of`. The salon MUST check that the old one belongs to this client and has not started. Having secured the new one, the salon posts
  `release { moved_to }` in the old deal, the client posts the same.
