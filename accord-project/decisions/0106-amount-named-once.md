# 0106. A role states an amount in the deal only once

- Status: accepted
- Date: 2026-12-28
- Extends: [0009](0009-accord-money-issuers.md) item 21; found while designing the "item repair" sphere
  ([0108](0108-domain-repair.md))

## Context
A plan takes the payout amount from a party's fact (`amount_from`) and counts the other party's objection period from
the first such fact (`after`). But the amount was taken from the **last** fact. A party wrote an honest act, the other
agreed with it or stayed silent, and at the very end of the period a second fact arrived with an amount for the whole
deposit: it was too late to object. This affected rental return, moving out of a home, and termination of telecom and
utilities.

## Decision
- The network accepts a fact from which a plan takes an amount **once** from a role; it rejects a second one. An
  arbiter's ruling already had this rule; now it is general.
- If a role made a mistake in the amount, it is corrected by the other party through a dispute, or by the arbiter. A
  plan where the amount is negotiated needs identical signatures of both parties (`agree`): there it can still be
  revised.

## Consequences
- The objection period again means what it promises: the amount seen at the start is the one that will be paid.
- The rule is in the core and in the network; the sphere profiles did not change.

## Alternatives considered
- **Count the period from the last fact.** Rejected: by repeating the fact the period can be dragged out endlessly.
- **Check at the agent and dispute.** Rejected: in the last second the agent will not make it; this is that very race.
