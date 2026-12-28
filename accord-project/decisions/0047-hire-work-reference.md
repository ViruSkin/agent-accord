# 0047. Work references in hiring

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0040](0040-domain-hire.md) (hiring and qualifications)

## Context
A nurse leaves a hospital and a year later looks for a job as a head nurse. The new employer needs her experience: what
she worked as and for how long. But a work reference easily turns into a dossier: "was late", "difficult", "was on sick
leave". And there must be no place where all of a person's jobs can be looked up.

## Decision
1. **What may be written is a closed list of profile fields**: employer, position, field, from when to when. No
   assessments, no reason for leaving, no health, no salary, no free text. The employer framework will not compose a
   reference with other fields, and the worker's agent will not accept one.
2. **With the worker's consent.** The employer prepares a draft from the contract. The worker checks it against their
   own contract and only then gives the keys for the copies. The agent will not accept an altered position or dates.
3. **Only those the worker showed it to can see it**, and only the fields the vacancy needs, as a separate copy on its
   own key. Same as a diploma or a licence: unlinkable applications (ADR 0040). The issuer's signature is always
   visible, otherwise the reference cannot be verified.
4. **There is no registry of references.** Whether to show a reference or stay silent is the person's decision.

## Consequences
- The core did not change. An employer issues references with the same copy batch mechanism as a university.
- Deferred: disputes over a reference (refusal to issue, wrong dates), length of service without disclosing the places
  of work (zero-knowledge proofs).
