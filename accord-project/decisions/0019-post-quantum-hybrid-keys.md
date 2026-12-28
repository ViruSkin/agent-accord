# 0019. Post-quantum keys: hybrid signature, key set, changing the algorithm without a fork

- Status: accepted
- Date: 2026-11-26
- Supersedes the cryptographic part of [0007](0007-core-stack-and-crypto.md) (signature, identifier, encryption)

## Context
Signatures in the core and the network rested on a single algorithm, Ed25519, and did:key was the public key itself.
This gives three weak points.
- A quantum computer sufficient for Shor's algorithm breaks Ed25519 and X25519. Records, agreements,
  passports and money in the network live for years. Data encrypted today can be stored and read
  later.
- A broken algorithm cannot be replaced: identity = key, and with the key the passport, reputation,
  journal and wallet would be lost.
- The signature does not state the algorithm; it was guessed from the did.

We do not economize on space in blocks or in the channel: reliability for decades matters more than size.

## Decision

**Key set.** A participant has not one key but a set `{ v: 1, sign, kem, next }`:
- `sign` — signing keys: **Ed25519** and **ML-DSA-87** (FIPS 204, the highest security level, 5)
  are mandatory. Root participants add **SLH-DSA-SHA2-256f** (FIPS 205): its security rests
  only on a hash function. Root participants are accreditors and issuers: they sign rarely, while their
  keys live for decades.
- `kem` — keys for encryption: **X25519** and **ML-KEM-1024** (FIPS 203, level 5), both mandatory.
- `next` — the hash of the public keys of the next set. It is announced in advance, and the keys themselves are not
  shown anywhere. Whoever breaks the current keys cannot "rotate the keys" on the owner's behalf: the next keys are not
  available even in public form.

Each key carries the name of its algorithm (`alg`). A new algorithm is a new name in the set, without a fork. So when
FN-DSA (Falcon) becomes a final standard, it can be added.

**The identifier** is `did:accord:z` + base58btc(SHA-256(canonical key set)). The set cannot be swapped:
a different set is a different did.

**The signature is hybrid, and all of them must verify.** A signature carries the whole key set and signatures by every
key of the set over the same bytes (with the prefix `accord/sig/v1` and the signer's did). The signature is
valid only if all of them verify. As long as even one algorithm holds, the signature cannot be forged. A set without
a post-quantum key is not accepted. Verification needs no network and no requests: everything is in the signature itself.

**Encryption is hybrid.** The key for the recipient: the X25519 shared secret and the ML-KEM-1024 secret together
(HKDF-SHA256); the content is AES-256-GCM. Sealed terms and the network's shielded notes work this way.

**The hash is SHA-256, as before.** Quantum search (Grover's algorithm) leaves SHA-256 with 128 bits
of preimage resistance — enough for a long time; the hash does not become the weak link. The hash
identifier carries the name of the algorithm (`sha256:…`): it can be changed the same way, without a fork.

**There is one master secret.** All the keys of the set and of the next set are derived from a 32-byte secret
(HKDF-SHA256 with an algorithm label). The key file has not changed: `{ did, seed_hex, root? }`.

**The cost.** A signature is 10.5 KB (14 KB in base64url): the key set is 5.8 KB, the Ed25519 and ML-DSA-87 signatures
4.6 KB. For root participants it is 60 KB (SLH-DSA is 49 KB). A journal record with a signature is about 14 KB; it was
about 0.3 KB. Signing in JS takes ~17 ms, verification ~6 ms (previously fractions of a millisecond). Repeated
verification of the same bytes (one transaction at each node of the network) is served from memory. A journal page is up
to 200 records (it was 1000).

The library is `@noble/post-quantum` (the same author and approach as `@noble/curves`, no native code).

## Consequences
- All dids have changed, and the reference examples have been regenerated. At the concept stage there are no real keys
  yet — that is why now.
- ML-DSA signatures are randomized (protection against fault attacks): the examples verify signatures rather than
  compare their bytes.
- A sender encrypts only to someone whose key set it has already seen — in any of their signatures (a profile, a record,
  a response). The set cannot be recovered from the did.
- **Deferred:** ~~a record of a key set change (by the announced `next`) and signature verification after the change~~ —
  done, ADR 0022; delegating a key to the agent; FN-DSA; making the root set mandatory for accreditors on the verifying
  side (currently the accreditor creates a root set itself).

## Alternatives considered
- ML-DSA only, without Ed25519 — lattices are younger; if a hole were found in them, nothing would be left.
- ML-DSA-65 — smaller and faster, but a lower security level. We do not economize on size, so level 5 was taken.
- SLH-DSA for all signatures — hundreds of milliseconds per signature and ~50 KB: the network and correspondence would
  stall. Kept for roots.
- The did as the public key itself (like did:key) — an ML-DSA-87 key in the did would give a 3.5 KB string in every
  reference and would not allow changing keys.
- Looking up the key set by did in the network or at an indexer — an extra request and a point of failure; the set in
  the signature makes verification self-contained.
