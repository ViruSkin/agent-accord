# Sphere "clinic appointment" — profile clinic/v0

ADR 0015. Implementation: `accord-node/examples/clinic/` (clinic), `accord-agent/examples/clinic/` (patient),
`accord-insurer/examples/health/` (insurer), scenarios — `accord-e2e/test/clinic.test.ts`.

## Roles
`patient`, `clinic`, `arbiter` (mandatory, drawn by the network from the common ones after a dispute, spec 06; not a role of the agreement),
`insurer` — if the insurer pays.

## Catalog
Schema `clinic` (example — `accord-indexer/examples/clinic-indexer/schema.json`):
- `clinic.card` — the clinic's card;
- `clinic.service` — a service: code, name, category (`therapy`, `dentistry`, …), specialty, price, duration, doctors.

Free slots are not published in the catalog.

## Clinic quote
The request is `{ service, at, doctor?, insurer? }`. The response contains:
- the service, the doctor, the time;
- `price` — the price, the no-show fee, the penalty; sealed for the patient, the clinic and the named insurer;
- rules: free cancellation, waiting for a late patient, the confirmation period;
- plan periods `{ cancel_free_ms, arrive_ms, serve_ms, confirm_ms }` — from the moment of the quote;
- the clinic's arbiters and their fee ceiling, the clinic's insurers, the deal key, the payout address.

## Insurer guarantee
The request to the insurer is `{ policy, clinic_quote }`:
- `policy` — a presentation of the insurance policy (a holder document, spec 09), fields `covers`, `excludes`,
  `annual_limit`, `copay_pct`;
- `clinic_quote` — the clinic's quote, which names this insurer.

The insurer MUST check its own signature on the policy, the holder and the service category. Its share is
`min(price × (100 − copay)/100, remaining limit)`. The response contains `share: { insured, patient }`, sealed for the
patient, the clinic and the insurer. The clinic MUST check that `insured + patient` equals the price.

## Facts
- `clinic`:
  - `arrived` — with the patient's meeting proof: the reception challenges the patient's phone over the near channel
    (`near: true`, ADR 0026);
  - `served` — the appointment took place;
  - `cancelled` — the clinic cancelled.
- `patient`:
  - `cancel` — cancellation;
  - `received` — the appointment took place;
  - `disputed` — dispute.
- `arbiter`: `ruling` with the fields `clinic`, `insured`, `no_show`, `penalty`, `forfeit`.

## Payment plan
Payout numbers with an insurer (without one there is no insurer's share and the following numbers shift by one):

| No. | To | From | When | Cancelled |
|---|---|---|---|---|
| 0 | the clinic | the patient's lock (the patient's share) | the appointment took place: `arrived` + `received`, or `served` and the period without a dispute; the arbiter's ruling | no-show, failure by the clinic |
| 1 | the clinic | the insurer's deposit (the insurer's share) | the same | the same |
| 2 | the clinic | the patient's lock (the no-show fee) | no-show: the arrival deadline passed without `arrived` (and the clinic did not cancel) | the patient came, the clinic cancelled |
| 3 | the patient | the clinic's deposit (penalty) | the clinic cancelled before arrival or did not mark `served` by the deadline | the appointment took place, no-show |
| 4 | the arbiter | the parties' deposits (the loser pays) | the arbiter's ruling | any outcome without a dispute |

**Full refund** — cancellation by the patient before `cancel_free_ms` (before arrival). A late cancellation is treated
as a no-show.

Deposits:
- the clinic deposits the penalty and the guarantee of the arbiter's fee when the patient's payment has arrived;
- the insurer deposits its share when the patient has opened the deal.
