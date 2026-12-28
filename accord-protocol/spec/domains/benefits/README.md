# Sphere "state payments" — profile benefits/v0

ADR 0124. Benefits, allowances, a pension — in money or in shares. Implementation: `accord-node/examples/benefits/` (agency),
`accord-agent/examples/benefits/` (person), scenarios — `accord-e2e/test/benefits.test.ts`.

## Roles
`person` — the author of the offer; `agency` — the payer, an organization whose passport has the claim `agency`.

## Program
`{ code, title, unit, amount, from, period_ms, right: { type, issuers [did], fields, match } }`. `unit` is an ISO 4217 currency or an ISIN. `right` is the document that gives
the right: the agency MUST NOT ask for anything beyond `fields`.

## Payment
1. Quote `{ program, period }` → the whole program, the period, the agency's passport, `deal_key`, `pay_to`. The agent MUST compare the program with the published one and check
   the passport **before** it shows any document.
2. Offer: `claim`, sealed for the agency, — the passport (`human`, `anchor`) and the presentation of the document with only `fields`.
3. The agency MUST check for every period: the holder is this person, the issuer is accepted, the values, the revocation in the network, that this anchor has not been
   paid for this program and period. It MUST take the period for the anchor before it answers.
4. Plan: `payouts: [person, release: deadline 0]`, `refund_all: refund by person`. The agency locks the amount right after the conclusion.

The agent comes for every period by a one-shot trigger; a refusal reaches the person with its reason.

## Public total
After a period the agency publishes the record `benefits.report { program, period, unit, payments, total }`. It MUST NOT contain people, anchors or deals.
