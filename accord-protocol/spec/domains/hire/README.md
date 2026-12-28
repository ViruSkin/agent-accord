# Profile `hire/v0` — hiring and qualifications (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0040-domain-hire.md`. Implementation: `accord-node/examples/hire/` (issuer of documents,
employer), `accord-agent/examples/hire/` (candidate), `accord-indexer/examples/jobs-indexer/` (vacancies),
`accord-verifier/examples/hire-registry/` (registry of people, universities, boards).

Diplomas, licenses, work references. New for the core — a **copy batch of a document** for unlinkable presentations
(section 09 §Unlinkability).

## Roles
| Role | Who | Acts through |
|---|---|---|
| `employee` | Candidate, then employee: a person | Agent |
| `employer` | Employer | Node |

The issuer of a document (a university, a licensing board, a former employer) does not take part in the deal: it issues
documents.

## Passports
- **Issuer of documents** — an organization passport with a right from the registry: `education` (diplomas), `licensing`
  (licenses). The employer MUST accept a document only with the signature of an issuer that has the right in question.
- **Candidate** — does not show a passport before being hired: applies from a one-time key.

## Catalog (indexer schema `jobs`)
- `jobs.employer` — name, industry.
- `jobs.vacancy` (key — `code`): `title`, `field`, `salary_from`, `location`, `remote`, `employment` (`full` | `part` | `shift` | `project`), `text`, `status` (`active` | `closed`),
  `requires: [{ type, fields, match }]` — which documents, fields and values are needed. An employer MUST NOT accept applications to a closed vacancy.

## Scenario
1. **Documents** are issued as a batch of copies bound to the candidate's one-time keys (`hire.diploma`, `hire.license`,
   `hire.reference`). The candidate collects them with their did and asks for new ones when they run out (`hire.copies`).
2. **Application** `hire.apply` — from a one-time application key, separate for each employer and vacancy: a fresh copy
   of each required document, only the required fields, a holder proof for the employer and the challenge
   `H({ vacancy, applicant })`. The employer MUST check: the signatures, the issuer's right, the holder proof, the fields,
   revocation in the network. If the candidate is suitable, they go on the shortlist.
3. **Job offer** — a quote only to the author of a shortlisted application: the person shows a signature by the
   application key over their did (the application link). The salary is sealed for the two of them.
4. **Contract** — an agreement `employee`/`employer`: the application link and the person's passport (sealed). Before this
   the employer does not know who applied; other employers never find out.
5. **Revocation** of a license — all copies at once; an employer that has a copy learns of it on the network event.

## Job board (ADR 0126)
An indexer with the schema `jobs` that also keeps candidate cards. Implementation: `accord-indexer/examples/jobs-indexer/job-board.ts`, `accord-agent/examples/hire/jobs.ts`,
`accord-node/examples/hire/recruiting.ts`, `accord-gateway/examples/hire/`; scenarios — `accord-e2e/test/jobs.test.ts`.

- **Rules** — a public record `jobs.rules { period, from, until, key, cards, card_ms, invites_per_day }`, exactly one per period. The agent MUST take the token key from the journal
  and MUST refuse a board with two records for one period.
- **Tokens** — `jobs.tokens { passport, blinded }` from the person's did: a passport with `human` and an anchor; `cards` one-time tokens (section 09 §One-time tokens) per anchor and
  period. A repeated request with the same `blinded` gets the same answer.
- **Card** — `jobs.card.place { card, token? }` from the card's one-time key. `card { v, by, board, card, documents, at, until, sig }`, the signature covers everything, domain `accord/job-card/v0`.
  A token (of this or the previous period) is required for a new card and for a longer term, not for a change. The body: `title`, `field`, `employment`, `remote`, `salary_from`, `experience_years?`,
  `skills?`, `zone?` (rounded to 0.05°), `text?`. Names and contacts MUST NOT be in it; the board MUST refuse contacts. `documents` — copies as in an application, the holder proof
  for the board with the challenge `H({ card })`. A document revoked in the network takes the card down (`jobs.card.down { reason }`).
- **Search** — `jobs.card.find { query, skip? }` and the stream `jobs.card.watch { query }`: only for an organization registered at the board with a valid passport. The employer MUST check
  the signature, the term, the documents and their revocation itself.
- **Invitation** — `jobs.invite { card, vacancy, sealed }`. Sealed for the card: `{ employer, url, card, vacancy, text?, at, sig }`, domain `accord/job-invite/v0`. The board MUST check that the vacancy
  is an open one of this employer in the catalog, allows one invitation per vacancy and card and `invites_per_day` per employer.
- **Inbox** — the stream `jobs.inbox` of the card's key: those waiting, then new ones at once (`jobs.invited`). The agent MUST check the employer's signature and take the vacancy and the address from the
  catalog. Invitations from blocked employers are dropped by the agent; the board MUST NOT be told of the block.
- **Answer** — an application with `card { did, sig }`: the card key signs `{ card, application, employer }`, domain `accord/job-card-link/v0`.

## Work reference
- The record `hire.reference` contains only the fields of the profile: `employer`, `position`, `field`, `from`, `to`. It
  MUST NOT contain the reason for leaving, assessments, health information, salary or any free text. An employer that
  draws up a reference with other fields violates the profile; the employee's agent does not accept such a reference.
- The reference is drawn up from the contract: position, field and start as in the contract, the end is the leaving date.
- **With the employee's consent.** The employer prepares a draft. The employee collects it (`hire.reference {}`) and
  checks it against their contract. If they agree, they send the hash of the draft and their one-time keys
  (`hire.reference { confirm, keys }`). Copies of the reference are then issued like any document of the sphere. If they
  do not agree, there is no reference, and a dispute follows.
- **Who sees it.** Only the employee. Each new employer gets its own copy and only the fields the vacancy requires (for
  example, the position and dates without the name of the previous workplace). The former employer's signature is always
  visible — without it the reference cannot be verified. There is no registry of references: whether to show one is up
  to the employee.

There is no money in the deal: wages are the profile [`payroll/v0`](../payroll/README.md), the probation period is a one-shot trigger.

## Deferred
- A dispute about a work reference (the employer refuses to issue it, wrong dates), length of service without disclosing
  workplaces.
- Verification without disclosure (a degree not below bachelor's, at least N years of experience), zero-knowledge proofs.
