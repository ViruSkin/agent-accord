# 0115. The life of a key: a one-time signature on a rotation, the network as its clock

- Status: accepted
- Date: 2026-12-28
- Extends: [0019](0019-post-quantum-hybrid-keys.md), [0022](0022-key-rotation.md)

## Context
A rotation (ADR 0022) was signed with the keys of the new set, and the secret of the new set could be derived from the current one.
Three things follow from that. Whoever steals the current secret in such a case can rotate the keys in the owner's place. The working
key that signs messages every day is also the one that made the rotation, so stealing it later is enough to rewrite the
rotation. And the time of the rotation is the owner's word: nobody can tell a signature made before it from one made after it and dated
back.

## Decision
1. **A separate one-time key signs a rotation.** The commitment `next` covers the hash of the next keys and the public value of a
   one-time hash signature key (LM-OTS, RFC 8554). Both come from the next-key secret, which is random, is never derived from the
   current one, and is destroyed after use. Without a next-key secret the keys cannot be rotated at all: no pretended protection.
2. **The did is the hash of the head of the first set** — of the hash of the keys and the commitment. A signature then carries the
   former sets as hashes: a rotation costs about 2 KB instead of 5.
3. **A key history does not branch.** The first known branch stays; on a network the recorded one is right. Length does not decide.
4. **The network is the clock of rotations.** It records the hash of a rotation and the time of the block; everyone counts from it.
5. **The owner says whether there was a leak.** `leaked: true` — signatures by the former sets count only if their time was
   established by someone else. Without a leak the past stays as it was: a planned rotation breaks nothing.
6. **Whoever verifies a signature says how it knows its time**: live, or at a time in the object. There is no "any set" mode in the
   reference code: the compiler asks.

## Rejected
- **The hybrid signature of the new set as well.** It adds 5 KB and nothing else: the hash that makes the did is the root of trust anyway.
- **Many-time hash signatures (LMS, XMSS).** They need a counter that must never go back; one signature per secret has none.
- **Forbidding old signatures altogether after a rotation.** Agreements, reviews and passports would have to be signed again.

## Consequences
- Everybody's did changes: there are no releases yet, so there is no compatibility layer.
- A lost next-key secret cannot be recovered: the way out is a new did and a new passport from the verifier.
