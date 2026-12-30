# accord-accreditor — the Accord accreditor framework

The framework on which any accreditor is built: applications from verifiers and arbiters, a journal of accreditations and revocations, checking an arbiter's stake in the Accord Network, slashing the stake on revocation. **Whom to accept and how to decide** are the rules of a particular accreditor (`AccreditorPolicy`): `roles`, `check` (the decision at the moment of application).

The root of trust: it keeps a public journal of verifiers' accreditations. In the concept
there is a single accreditor, in the role of the state (ADR 0006). The protocol allows several.

Specification: `accord-protocol/spec/09-verification.md`. Shared code — `accord-core`.

## Examples
- `examples/state` — in the role of the state: verifiers and arbiters, the operator decides; a verifier without a contact for complaints is refused at once.
- `examples/stake-only` — arbiters by stake: a verified stake means accreditation at once for 90 days, the liability is the stake itself.

`src/cli.ts` is the common operator command line for any accreditor.

## Arbiters
`cli arbiters --chain <network did>=<node url> --chain-id <name> --min-stake <amount> [--currency RUB]` —
accept applications from arbiters with a stake. The stake is an open network transaction `stake.lock` in favor of
the accreditor. The accreditor is subscribed to the network and sees the stake at the moment of the block: the amount, the currency, whose
it is. An arbiter's accreditation is a record `accord.accreditation.arbiter` with its address (a new address is a record `accord.accreditation.arbiter.address`, ADR 0146);
`revoke <did> --reason … --slash` revokes it and slashes the stake (`stake.resolve`). With `--judge <did> …` the stake is taken only by the votes of these judges
(ADR 0165): `accuse <did> --amount … --to <who has suffered> --reason …`; the accreditation without a stake is revoked by itself.

## How it works

1. A verifier sends an application `accreditor.apply` (name, passport kinds, contact).
2. The accreditor's operator reviews the applications and approves or rejects them.
3. On approval a record `accord.accreditation` is written to the public journal: which
   verifier, for which passport kinds, from and until which date, and its address (`url`),
   if it gave one. Checking parties fetch the verifier's revocation log at that address.
4. Anyone reads the journal through `accord.log.get` and checks passports against it.
5. On a violation the operator revokes the accreditation **from a date** (`accord.accreditation.revoke`):
   passports issued from that date on are invalid.

A verifier's stake is required with `cli arbiters … --verifier-stake <amount>`; without it `deposit` in the record is `null`. An arbiter's stake is in
the Accord Network (see "Arbiters").

## Messages

| Type | From | Response |
|---|---|---|
| `accord.log.get` | anyone | `accord.log.records` — the public journal |
| `accreditor.apply` | a verifier | `accreditor.application` — `{ id, status }` |
| `accreditor.anchor` | an accredited verifier | `accreditor.anchor_value` — `{ evaluated }`. Body: `{ sphere, blinded }` — the document number is blinded (OPRF, ADR 0067), the accreditor does not see it |
| `accreditor.watch` (WebSocket) | the same verifier | the current state, then the decision at the moment it is made |

## Running

```bash
bun install
bun run cli init                     # keys and journal in ./data (secret, do not commit)
bun run cli serve --port 7100        # service at http://127.0.0.1:7100
bun run cli applications             # pending applications
bun run cli approve <id> --days 365
bun run cli revoke <did> --reason "…" --since 2026-11-01T00:00:00Z
bun run cli log
bun test
```

The service only accepts applications and serves the journal. Only the operator writes to the journal, through the
command line.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from the contributors.
