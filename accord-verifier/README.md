# accord-verifier — the Accord verifier framework

The framework on which any verifier is built: receiving applications, issuing passports with selective disclosure, a revocation log, accreditation with an accreditor. **How to check** and **which claims to derive** are the rules of a particular verifier (`VerifierPolicy`): `kinds`, `check` (the decision at the moment of application: issue, refuse or leave to the operator), `derive` (derived claims).

A verifier checks a person (behind an agent) or an organization (behind a node) and issues a **passport**.
It must itself be accredited by an accreditor (`accord-accreditor`).

Specification: `accord-protocol/spec/09-verification.md`. Shared code — `accord-core`.

## Examples
- `examples/notary` — a "notary": the operator decides; `age_over_18` / `age_over_21` are derived from the date of birth.
- `examples/registry` — organizations checked against a registry: a passport or a refusal at the moment of application, without an operator.

`src/cli.ts` is the common operator command line (applications, approval, revocation) for any verifier; its `serve` uses the default rules (the operator decides, claims are as reported).
- [examples/civil-registry](examples/civil-registry/registry.ts) — a civil registry: people file their wills, a record of a death sets them in motion (ADR 0133).
- [examples/device-maker](examples/device-maker/policy.ts) — a device maker as a verifier (device passport, kind: device).
- [examples/food-registry](examples/food-registry/policy.ts) — a registry for meal delivery (ADR 0038).
- [examples/fund-registry](examples/fund-registry/policy.ts) — a registry for the fundraising sphere (ADR 0089).
- [examples/fx-registry](examples/fx-registry/policy.ts) — a registry for the currency exchange sphere (ADR 0087).
- [examples/gov-registry](examples/gov-registry/policy.ts) — a state registry (ADR 0039).
- [examples/health-registry](examples/health-registry/service.ts) — a medical license registry service: applications are decided at once by the example's rules.
- [examples/hire-registry](examples/hire-registry/policy.ts) — a registry for hiring (ADR 0040).
- [examples/id-registry](examples/id-registry/policy.ts) — a registry of identity documents.
- [examples/lease-registry](examples/lease-registry/policy.ts) — a registry for home leasing (ADR 0037).
- [examples/property-registry](examples/property-registry/policy.ts) — a registry for the title transfer sphere (ADR 0078).
- [examples/stay-registry](examples/stay-registry/policy.ts) — a registry for the hotel sphere (ADR 0077).
- [examples/stocks-registry](examples/stocks-registry/policy.ts) — a registry for the securities sphere (ADR 0093).
- [examples/telecom-registry](examples/telecom-registry/policy.ts) — a registry for the telecom sphere (ADR 0075).
- [examples/tours-registry](examples/tours-registry/policy.ts) — a registry for the group tours sphere (ADR 0088).
- [examples/works-registry](examples/works-registry/policy.ts) — a registry of tradespeople and contractors (ADR 0036); knows the owners of organizations from its own book and puts their hidden marks into the passport (ADR 0168).

## Privacy

- The passport is handed to its holder, sealed for their key (`sealed` in the reply). It is also kept sealed until it expires, so
  neither the verifier nor a copy of its disk can read it. It does **not** get into the public journal.
- Only the **revocation log** is public: the passport number and the reason.
- After issue the verifier does not keep the claim values: its internal records hold
  only the claim names, the terms and the holder.
- The kind mark (`human` / `organization`) is set by the framework. Other derived claims
  are set by the verifier's rules (`derive`): for example, the "notary" derives
  `age_over_18` and `age_over_21` from the date of birth, and then the date of birth need not be shown.
- Decoys are added to the passport so that the number of hashes does not reveal how many
  claims it contains.
- **Copy batch** (`verifier.copies`, ADR 0065): the holder takes copies of the passport on one-time keys and shows
  each checking party a different one, so presentations cannot be linked. The holder brings the claims, and the verifier
  checks them against the hashes. Revoking the passport revokes the copies too.

## Messages

| Type | From | Response |
|---|---|---|
| `accord.log.get` | anyone | the revocation log |
| `verifier.apply` | an agent or a node | `verifier.application` — `{ id, status }`. Body: `{ kind, claims, audience? }` |
| `verifier.user_credential` | the passport holder | `verifier.user_credential.issued` — a user credential on the key of the holder's device for AP2 mandates (ADR 0069). Body: `{ credential, device }` |
| `verifier.copies` | the passport holder | `verifier.copies.issued` — copies of the passport on one-time keys (ADR 0065). Body: `{ credential, disclosures, keys }` |
| `verifier.watch` (WebSocket) | the same applicant | the current state, then the decision — with `credential` and `disclosures` — at the moment of approval |

Audience-bound passport: the application states `audience` (the recipient's did). The default term is
1 day, the maximum is 7.

## Running

```bash
bun install
bun run cli init
bun run cli apply-accreditation --accreditor <did> --url http://127.0.0.1:7100 --name "Center No. 1"
bun run cli accreditation-wait     # the accreditor's decision arrives by itself
bun run cli serve --port 7200
bun run cli applications
bun run cli show <id>        # what the applicant reported about themselves
bun run cli approve <id>
bun run cli revoke <passport-id> --reason key_compromised
bun test
```

## Limits of the concept
- "Checking" means that the operator looks at what the applicant reported about themselves and approves. There are no real
  documents.
- Claims are sent over HTTP without encryption. Encryption comes later (section 10).
- There are no batches of passports for several dids yet. An agent can submit several applications.
- No fee for a passport is provided for.

## Taxi
[examples/taxi-registry](examples/taxi-registry/policy.ts) — a taxi registry (drivers and cars, passport kind `vehicle`) and a medical station
(a short passport for a shift). It gets the reputation anchor from the accreditor blindly: neither the accreditor nor the passport sees the document number (ADR 0012, 0067).

## Rental
[examples/rental-registry](examples/rental-registry/policy.ts) — a registry of vehicles and drivers: license categories (A, B), a passport of
a rental vehicle with its owner (`keeper`), rental companies (organizations) and private owners (people). The anchor comes from the accreditor (ADR 0013).

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from the contributors.
