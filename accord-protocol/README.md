# Agent Accord — protocol specification

The normative description of the Agent Accord protocol. Status: **draft v0**, everything may
change.

## Conventions

- The key words **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, **MAY** are to be interpreted
  as in RFC 2119.
- Terms come from the glossary `accord-project/docs/glossary.md`.
- The documentation, field names and type names are in English.
- Each section ends with "Open questions"; the consolidated list is
  [spec/open-questions.md](spec/open-questions.md).

## Sections

| No. | Section | Status |
|---|---|---|
| 00 | [Overview](spec/00-overview.md) | sketch |
| 01 | [Identity and keys](spec/01-identity.md) | v0: keys and did |
| 02 | [Records and journal](spec/02-records-and-journal.md) | v0 |
| 03 | [Indexers and search](spec/03-indexer.md) | v0: schemas, registration, search |
| 04 | [Negotiation and agreement](spec/04-negotiation.md) | v0 |
| 05 | [Fulfillment and settlement](spec/05-fulfillment-and-settlement.md) | v0 |
| 06 | [Arbitration](spec/06-arbitration.md) | v0 |
| 07 | [Reputation](spec/07-reputation.md) | v0 |
| 08 | [Sphere profiles](spec/08-domain-profiles.md) | sketch |
| 09 | [Verification and accreditation](spec/09-verification.md) | v0 |
| 10 | [Messages and envelope](spec/10-envelope.md) | v0 |
| 11 | [Audit by warrant](spec/11-audit.md) | v0 |
| 12 | [Accord Network](spec/12-network.md) | v0: transactions, blocks, consensus, issuer money, escrow, shielded wallets |
| 13 | [Storage](spec/13-storage.md) | v0: files by digest, journal mirrors, storage contract |
| 14 | [AP2 compatibility](spec/14-ap2.md) | v0: Agent Payments Protocol mandates on the gateway, payment without a human within constraints |

- `schemas/` — machine-readable core schemas
- `test-vectors/` — test vectors for all sections ([description of the checks](test-vectors/README.md))
- `spec/domains/` — profiles of the example spheres ([list](spec/domains/README.md))
- [CHANGELOG.md](CHANGELOG.md)

## License
Texts, specification, schemas and test vectors are under [CC BY 4.0](LICENSE): you may freely use, modify and
implement them, including in commercial and government systems, with attribution (Agent Accord Project).
