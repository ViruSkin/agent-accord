# accord-core — shared library of the Accord core

Code that **all** participants need: the agent, the node, the indexer, the verifier, the
accreditor, the Accord Network. The participants themselves are implemented in their own repositories (the plan is in
`accord/CLAUDE.md`) and use this library.

Normative definitions are in `accord-protocol`; here there are only references to its sections.

Status: **in progress**. Stack — TypeScript + Bun (ADR 0007). Ready modules: `identity`, `record`, `log`, `envelope`, `credential`, `http`, `logsync`, `fs`, `schema`, `indexing`, `search`, `verification`.

## Running

```bash
bun install
bun test              # tests, including the test vectors from ../accord-protocol
bun run typecheck
bun run gen-vectors            # regenerate the test vectors for records, journals, envelopes, passports (only deliberately)
bun run gen-vectors:sections   # the same for the other sections: 01, 03–07, 09, 11 and the near channel
```

## Modules (plan)

| Module | What it does | Specification |
|---|---|---|
| `identity` ✅ | Key set (Ed25519 + ML-DSA-87, SLH-DSA for roots; X25519 + ML-KEM-1024), did:accord, hybrid signature and verification, key agreement for encryption; key rotation to the announced set (`rotateKeys`: signed by a one-time hash key, `ots`; the history is in every signature; whoever checks says how the time of a signature is known) | 01, ADR 0019, 0022, 0115 |
| `power` ✅ | Power of attorney: issue (`issuePower`, by consent or by law), present, verify (`verifyPower`: signatures, passports, scope, revocation); `ProviderDeals` verifies it before accepting (`behavior.powers`) and responds on behalf of a principal (`behavior.actingFor`); `DealClient.propose` verifies powers of attorney in acceptances (`powers`, `expectPrincipals`) | 04, ADR 0096 |
| `record` ✅ | Canonical serialization (JCS), the signed header, hash identifier, signing and verification of a record | 02, ADR 0116 |
| `log` ✅ | Journal: adding records, chain verification (including from a known head), proof of a fork. The `LogStorage` storage interface; the core has only in-memory storage, the rest is up to the participants | 02 |
| `envelope` ✅ | Signed message envelope: creation, reply, verification (recipient, times), replay protection, the `Channel` interface | 10 |
| `schema` ✅ | Meta-schema: field types, required fields, filters, variant axes; checking a schema and data against it | 03, ADR 0005 |
| `indexing` ✅ | Messages between a participant and an indexer, and signed receipts | 03 |
| `agreement` ✅ | Offer, acceptance, multi-party agreement, roles; the author's roles by power of attorney (`principals`), acceptance on behalf of a principal (`principal`), `principalsOf` | 04 |
| `fulfillment` | Fulfillment facts and their verification against the agreement | 05 |
| `credential` ✅ | Passports with selective disclosure, accreditations, revocations, the trust view `TrustView`, presentation | 09 |
| `http` ✅ | HTTP channel: the `HttpChannel` client, the verified `request`, the server handler `createMessageServer`, `accord.error` errors | 10 |
| `meeting`, `proximity` ✅ | Meeting proof; a meeting over the near channel (BLE, NFC): challenge, ping-pong round trip, a token for the challenge, the `ProximityLink` interface; entry by a document (`requestEntry`, `answerEntry`) | 05, 09, ADR 0012, 0026, 0027 |
| `audit` ✅ | Audit copy (Shamir k of n, shares under a hybrid key), warrant, disclosure | 11, ADR 0023 |
| `fs` ✅ | Concept helpers: a journal in a JSONL file (`FileLogStorage`), a key file with mode 0600, the next-key secret in a separate file, `rotateKeyFile` | 01, 02 |
| `search` ✅ | Query language (eq/in/range filters, text, search area, variants, the `sort` order), matching a record against a query, the indexer's signed response and its verification by the agent: the sort key of each row, page boundaries, omission proof | 03, ADR 0025 |
| `verification` ✅ | Verifier client: applying for a passport and receiving it | 09 |
| `logsync` ✅ | Reading someone else's journal: `accord.log.get`, paged serving and chain verification | 02 |
| `will` ✅ | Messages around a will: an address to receive money at, filing with a registry | 01, 12, ADR 0133 |
| `purse` ✅ | Joint purse: the charter and its checks, the choice of a rule, the share of a member who leaves, messages between members | 01, 12, ADR 0127 |
| `storage` ✅ | Storage: files by digest, receipts, journal mirrors, reading a journal from the author and its mirrors (`fetchLogAny`), storage contract | 13, ADR 0032 |

## Extension interfaces
See [docs/architecture.md](docs/architecture.md).

## Rules
- The library contains no code of specific participants or spheres.
- Code refers to the specification with a comment like `// spec: 02 §Requirements`.
- A divergence from the protocol starts with a question in `accord-protocol/spec/open-questions.md`.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from the contributors.
