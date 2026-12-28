# 0007. Core stack and cryptography

- Status: accepted; the cryptography (signature, identifier, encryption) is superseded by [0019](0019-post-quantum-hybrid-keys.md)
- Date: 2026-11-23

## Decision

**Concept stack:** TypeScript on Bun in all implementation repositories. Libraries of
`accord-core`:

| Task | Library |
|---|---|
| Ed25519 | `@noble/curves` |
| SHA-256 | `@noble/hashes` |
| base58 / base64url / hex | `@scure/base` |
| JCS canonical serialization | `canonicalize` |
| Tests | `bun test` |

Other repositories include the core as a local dependency, `file:../accord-core`.

**Cryptography and formats of protocol v0:**
- signature — **Ed25519**;
- participant identifier — **did:key** (Ed25519, base58btc);
- hash — **SHA-256**, hash identifier `sha256:<hex>`;
- canonical serialization — **JCS (RFC 8785)**;
- numbers in data are safe integers only (money is in minor units or a string);
- each kind of signature has its own prefix (for records, `accord/record/v0\n`), so that a signature
  over one kind of object cannot be passed off as a signature over another.

**Language independence:** reference examples are in `accord-protocol/test-vectors/`.
Any implementation in any language must match them.

## Consequences
- A future Rust implementation (for example, for the Accord network) is checked with the same examples.
- `@noble/curves` is used instead of `@noble/ed25519`: it already includes SHA-512
  and needs no configuration.

## Alternatives considered
- Rust — suits the network and heavy load, but slows down iterations of the concept.
- Deterministic CBOR — more compact, but harder to read and debug.
