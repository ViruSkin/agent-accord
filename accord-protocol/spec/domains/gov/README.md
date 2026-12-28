# Profile `gov` — public services (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0039-domain-gov.md`. Implementation: `accord-node/examples/gov/` (agency),
`accord-agent/examples/gov/` (applicant and checker), `accord-indexer/examples/gov-indexer/` (catalog),
`accord-verifier/examples/gov-registry/` (registry of citizens and agencies).

Certificates, extracts, permits. New for the core — **document revocation** (section 09).

## Roles
| Role | Who | Acts through |
|---|---|---|
| `applicant` | Applicant: a person | Agent |
| `agency` | Agency | The agency's node |

The checker (a bank, a venue, an employer) does not take part in the deal: the holder shows it the document.

## Passports
- **Agency** — an organization passport with the claim `agency` (`business`, `fire`, `health`, `land`…) from the
  state registry. Only such a signature is accepted as the signature of the state.
- **Applicant** — a person's passport (`human`, `anchor` of the sphere `gov`), sealed for the agency.

## Catalog (indexer schema `gov`)
- `gov.agency` — name, kind, region.
- `gov.service` (key — `code`): service, agency, state fee `fee`, statutory term `term_days`, what to present, region.

## Scenario
1. **Quote** `{ service }`: `doc_type`, the state fee (open — it is the law), the statutory term `term_ms`,
   `requires: [{ type, agency, fields }]` — which documents of which agencies to show and which fields; the agency's
   passport. The agent MUST check that the agency is of the right kind and the state fee is as in the catalog.
2. **Application** — in the agreement, sealed for the agency: the passport and presentations of the required documents,
   **only the required fields**. The agency MUST check: the holder is the applicant, it is signed by an agency of the
   right kind, the expiry, **not revoked** (in the network, at the moment of acceptance). If a document is missing or
   revoked, the application is not accepted.
3. **State fee** is locked in escrow. The agency keeps the case under the deal id (the hash of the signed offer).
4. **Issuance** — a document (section 09) signed by the agency, whose holder is the applicant; the fact `issued`
   (`about` — the digest of the document). The agent collects the document itself (`accord.document.fetch`) and checks
   it against the digest in the network.
5. **Refusal** — the fact `refused { reason }`.
6. **Revocation** — the agency's `document.revoke`. An agency that issued a document on the basis of a revoked one
   revokes its own after it — on the network event. The holder and the checkers learn of it from the same subscription.

## Appeal of refusal
- The agency MAY name in the quote the court where its refusals are appealed (`court { did, url }`). The court is an
  organization from the same registry with `agency: court`. The court is then the role `court` in the application from
  the very beginning.
- The appeal periods are the law, the court states them in its quote: `rules { appeal_ms, court_ms, redo_ms }`. The
  agent MUST check the court's passport.
- A refusal (`refused`) returns the state fee not at once but when `appeal_ms` has passed without an appeal.
- An appeal is the fact `appealed { reason }` from the applicant (it stops the refund) and the message
  `gov.appeal { agreement }` to the court. The case materials are the application in the agreement and the facts in the
  network.
- The court's decision is a fact:
  - `upheld` — the refusal stands, the state fee goes back;
  - `annulled` — the refusal is annulled. The agency MUST issue the document within `redo_ms` — on the network event,
    without polling. If it does not, the state fee goes back and the failure to comply with the decision remains in the
    network.
- If the court has not decided within `court_ms`, the state fee goes back.
- The court neither holds nor receives money.

## Payment (plan `gov/v0`)
- The state fee goes to the agency on issuance (`issued`).
- Everything back — if there is no document by the statutory deadline or the agency has refused (with a court, by the
  rules of §Appeal of refusal). The delay remains in the network: the deal closes by deadline without `issued`.

## Deferred
- Revocation by court order (a warrant, section 11), a fee for an appeal, an appeal against a revocation.
- Free services (without escrow — how to record the deadline), an employee's signature on top of the agency's signature.
- The state fee not being returned on refusal where the law says so — the agency's rule; at present it is always returned.
