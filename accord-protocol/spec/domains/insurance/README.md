# Sphere "insurance" — profile insurance/v0

ADR 0170. A thing, a home, a trip. Implementation: `accord-insurer/examples/policy/` (insurer, assessor), `accord-agent/examples/insurance/` (insured), scenarios —
`accord-e2e/test/insurance.test.ts`.

## Roles
`insured` — the payer; `insurer` — an organization with the claim `insurance_license` and a reserve behind promises (spec 12); `arbiter` — mandatory, drawn by the network after a
dispute (spec 06). Those whose word decides — a station, an assessor — are not parties: the policy names them.

## The policy
Quote `{ product, ask }` → `what: "policy"`, `object`, `rules`, `limit`, `premium` (for one period), `plan { parts, period_ms, cover_ms, claim_ms }`, `reserve` (the stake), `credential`, arbiters,
`deal_key`, `pay_to`. `parts` — from 1 to 4. A rule has a `kind`, one of each, and is one of two:
- `{ posted: { by, topic, field, min }, pays }` — a common fact (spec 12) of this participant has `field` of at least `min`: a fixed sum;
- `{ assessors, deductible }` — a document `insurance.damage { policy, kind, at, damage }` signed by one of them: the damage above the deductible.

```
covered = fact covered by insurer
over    = deadline parts·period_ms + claim_ms ∧ not disputed
payouts:
  k < parts  premium   → insurer  amount_from: ruling.premium   release: covered ∧ deadline k·period_ms ∨ ruling   cancel: covered ∧ cancel by insured
  parts      contested → insured  from_deposit: insurer  amount_from: ruling.claim   release: ruling   cancel: over
  parts + 1  arbiter   → arbiter  from_deposits   release: ruling   cancel: over
refund_all: not covered ∧ (deadline cover_ms ∨ cancel by insured ∨ cancel by insurer)
dispute_event: disputed;   forfeit_from: ruling.forfeit
```
- Before buying the agent MUST check the license, that it trusts everybody the rules rely on, and the reserve with this limit added.
- The insurer MUST state `covered` only after the network has accepted a statement of promises with this policy. The promise is the limit less what has been paid, until `claim_ms` after
  the end. The agent MUST check it in the statement (spec 12 §Reserve behind promises).
- The policy covers from `covered` to the end of the last period; after `cancel` by the insured — to the end of the period that has begun.

## A claim
- The insured's agent asks for a quote with `claim` — `{ policy, kind, document? }` sealed for the insurer. For a rule with `posted` it MUST do so on the event `posted` itself, without the person.
- The insurer decides at once and MUST answer either with a quote `what: "payout" { policy, ref, amount }` or with a refusal and its reason. `ref` — the topic or the id of the document: one event is
  paid once. The sum is what the rule gives, not above what is left of the limit; it did not happen while the policy covered — nothing.
- The payment is a deal of its own: the payer is the insurer, one payout to the insured, released at once.
- The agent counts the sum itself. Less, a refusal without a ground or no payment is a dispute.

## Dispute
`disputed` by the insured, one for a policy. The insurer MUST put up what is left of the limit and the guarantee of the arbiter's fee. The ruling names `claim` and `premium` — how much is due for
each period not yet paid — and ends the policy. What was not put up and not paid is taken from the reserve: the regulator accuses, `to` — the insured.

## Deferred
Several insurers of one thing, recourse against whoever is guilty, a policy for somebody else, liability insurance.
