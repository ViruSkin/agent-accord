# 08. Sphere profiles

## Purpose
How a sphere plugs into the core without changing it.

## Who describes what (ADR 0005)

| What | Who describes it | Where |
|---|---|---|
| Catalog data: fields, attributes, variants, filters | **Indexer** | Its schemas (section 03) |
| The deal: roles, obligations, fulfillment attestations, settlement | **Sphere profile** | `spec/domains/<name>/` |

## Contents of a sphere profile (draft)
1. Identifier and version.
2. **Roles** in the deal and the obligations of each role.
3. **Fulfillment attestations**: which are needed, who signs them, in what order.
4. **Settlement mode** and the conditions for payouts and refunds (section 05).
5. MAY: a vocabulary of claims for reputation; a sample indexer schema for the sphere.

## Requirements
- A profile MUST NOT require changes to the core. If it does, that is a sign that the core is
  incomplete; the question goes to [open-questions.md](open-questions.md).

## Who publishes profiles (ADR 0030)
There is no central registry of profiles. A profile is a name with a version (`name/vN`); its description is published
by its author, and its checks are in the participants that understand it. An indexer MAY collect profile descriptions,
as it does schemas. A new version is a new name: a participant answers only to the versions it knows.

## Profile versions in concluded deals
- **A deal lives by the version it was concluded with.** The profile is part of the signed offer; no party can
  change it alone. A participant that has moved to a new version MAY answer new requests only with it, but MUST
  serve open deals of the former version until they close: facts, messages, payout conditions.
- **Migration is by a new agreement with everyone's consent.** The new agreement carries `terms.supersedes` = the id of
  the former one; the profile has the same name and a different version; all parties of the former agreement are parties
  to the new one and have signed it (roles may be named differently, new parties may be added). A participant MUST check
  this (`supersedeErrors` in the core).
- The former deal closes under its own plan — usually by mutual consent of the parties (refund to the payer); the new
  deal is paid under its own plan. If the plan of the former deal does not allow closing it by consent, it lives by its
  version to the end.
- A contract is extended and revised within one version in the same way (for example, a new housing lease — `renew_of`):
  the reference to the former agreement is in the terms of the new one.
