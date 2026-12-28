# 0022. Key rotation to a set announced in advance

- Status: accepted
- Date: 2026-11-27
- Extends: [0019](0019-post-quantum-hybrid-keys.md)

## Context
A did is the hash of the first key set, and from the very beginning the set announces the hash of the next one (`next`).
While there was no rotation record, a stolen key could not be replaced: a new key is a new did, and the passport,
journal, reputation and wallet would be lost with the old one. The same goes for a broken algorithm.

## Decision
1. **Rotation goes to the announced set.** The rotation record is `{ v, did, n, prev, keys, at, sig }`: the hash of the
   new set's keys matches the previous set's `next`, and the **new** set signs it. The previous keys do not sign it:
   they may have been stolen. Whoever stole the current keys but has not seen the next-key secret cannot rotate the keys
   on the owner's behalf — the public keys of the next set are nowhere to be found.
2. **The next-key secret is kept apart.** The secret of the next set is stored not in the key file but in a separate
   file (`next-key.json` at the agent), which the person SHOULD take off the machine. On rotation a new next-key secret
   is created, and its hash goes into the new set's `next`. Keys created earlier without a separate secret derive it
   from the current one: their first rotation protects against a broken algorithm but not against theft; after that the
   secret is separate.
3. **The signature carries the history.** After a rotation the signature is `AXS2`: the first set, all rotation records
   and signatures by the current set. Anyone who has not heard of the rotation can verify it: everything is in the
   signature itself, as before.
4. **The previous set is no good after rotation.** Having learned of a rotation, a verifying party does not accept what
   is signed by the previous set: an envelope — never (it is a live message); an object with its own time — if that time
   is after the rotation; a journal record — if it comes after the rotation record. What was done before the rotation
   remains valid: passports, agreements, records, revocations.
5. **A rotation becomes known at once.** The record `accord.keys.rotated` goes into the participant's journal: indexers
   and other subscribers receive it by subscription. In addition, every new signature carries the history.
6. **The did, passport, journal, reputation and wallet stay the same.** The wallet address is derived from the secret of
   the first set and does not change on rotation. What was sealed before the rotation the owner opens with the previous
   secrets — they are kept.

Only the person performs a rotation: the `keys rotate` command at the gateway. The AI has no such tool — it does not see
the next-key secret.

## Consequences
- The signature is larger after a rotation: each previous set with its rotation signature is about 16 KB. We do not
  economize on size (ADR 0019).
- Whoever has not yet learned of the rotation will accept a signature by the previous set. That is why a rotation is
  delivered by subscription, not by polling.
- A thief can sign an object with the previous set and put a time before the rotation. For a journal this is a fork (it
  is visible); for quotes and envelopes the lifetime has already expired. Long-lived "backdated" objects (a passport
  issued by someone who stole a verifier's keys) remain a risk — they are revoked in the usual way.

## Deferred
- Moving the wallet to a new secret on rotation: a stolen key file currently gives away the wallet too.
- Key rotation for organizations' nodes, indexers and in the network (they have the core's common mechanism but no
  commands).
- Keeping learned rotations across restarts at the verifying party (currently they come from journals on synchronization).
- Delegating a key to the agent; FN-DSA.

## Alternatives considered
- The previous set signs the rotation — then a thief can do it too.
- Revoking a key without replacement — the did would be lost along with everything tied to it.
- Asking the network for the current set at every verification — a request and a point of failure; the history in the
  signature verifies itself.
