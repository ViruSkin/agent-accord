# 01. Identity and keys

## Purpose
How a participant is identified in the protocol and how its signatures are verified.

## Requirements (draft)
- A participant's identity MUST be derived from its set of public keys.
- A participant MUST be able to change (rotate) a key without losing history.
- The protocol does not transfer the right to sign to another did: the limits for the AI are set by the gateway, and the
  narrow right to a single deal is a one-time role key (§Decisions on lookup and delegation, ADR 0030).
- A key rotation SHOULD be published as a record in the participant's journal (§Key rotation).

## Connection to the real world
A key by itself does not say who is behind it. That is confirmed by verifiers' passports
(section 09).

## Key set (v1, ADR 0019)
A participant is a **key set**, canonical JSON (JCS):
`{ "v": 1, "sign": [{ "alg", "pk" }, …], "kem": [{ "alg", "pk" }, …], "next": "sha256:…" }`
(`pk` is base64url without padding).
- `sign` MUST contain `ed25519` (32 bytes) and `ml-dsa-87` (2592 bytes) and MAY contain
  `slh-dsa-sha2-256f` (64 bytes) — in this order, each at most once. A set with
  `slh-dsa-sha2-256f` is a **root key set**. Those whose keys live long and sign rarely SHOULD have a root key
  set: accreditors and issuers.
- `kem` MUST contain `x25519` (32 bytes) and `ml-kem-1024` (1568 bytes) — in this order.
- `next` is the `hashId` of `{ sign, kem }` of the next set: the key rotation is declared in advance, while the
  keys of the next set themselves are not shown until the rotation.
- There are no other fields or algorithms. A set with an unknown algorithm, without a mandatory key, or with a different
  order or key length MUST NOT be accepted.

## Identifier
`did:accord:z` + base58btc(SHA-256(canonical bytes of the key set)), 32 bytes of hash.

## Signature
A signature over bytes `M` (each kind of object has its own prefix, for example `accord/record/v0\n`):
- the input of each algorithm is `accord/sig/v1\n` ‖ signer's did ‖ `\n` ‖ `M`;
- the signature bytes: `AXS1` ‖ u32be(length) ‖ canonical key set ‖ for each `sign` key in
  order: u32be(length) ‖ signature;
- the verifying party MUST make sure that the set is valid, its hash gives the signer's did, there are signatures for
  all keys of the set and **all** of them verify, and there are no extra bytes. A signature by classical keys alone
  MUST NOT be accepted.
- Ed25519 — RFC 8032; ML-DSA-87 — FIPS 204; SLH-DSA-SHA2-256f — FIPS 205 (pure mode, empty context).
  ML-DSA and SLH-DSA signatures SHOULD be made with randomness (hedged): the same signature never repeats.

## Key agreement for encryption
The sender takes the recipient's `kem` keys from its set (from any verified signature of the recipient):
ephemeral X25519 → `epk`, ML-KEM-1024 encapsulate → `kct`; the key is
HKDF-SHA256(ikm = X25519 shared secret ‖ ML-KEM secret, salt = epk ‖ kct ‖ recipient's did,
info = `accord/kem/v1 ` + purpose), 32 bytes.

## Master secret (recommendation for implementations)
All keys of the set are derived from a 32-byte secret: HKDF-SHA256(seed, info = `accord/key/v1 ` + algorithm
name). The secret of the next set SHOULD be created separately (the **next-key secret**) and stored off the
machine where the participant runs: then a stolen secret of the current set does not let anyone rotate keys on the
owner's behalf. If there is no separate one, it is derived as HKDF(seed, `accord/key/v1 next`); such a rotation protects
against a broken algorithm, but not against theft of the secret.

## Key rotation (v1, ADR 0022)
A **rotation record** is `{ v: 1, did, n, prev, keys, at, sig }`:
- `n` — the number of the new set (the first set is 0), `prev` — the `hashId` of the previous set;
- `keys` — the new set; `hashId({ sign, kem })` of the new set MUST match `next` of the previous one;
- `at` — the time of the rotation; not earlier than the time of the previous rotation;
- `sig` — signatures by all keys of the new set (u32be length ‖ signature, in `sign` order) over the input
  `accord/sig/v1\n` ‖ did ‖ `\n` ‖ `accord/keys/v1\n` ‖ JCS(record without `sig`).

The former keys do not sign the record: they may be stolen. Only whoever holds the secret of the declared set can
make the record.

The **key history** is the first set (its hash is the did) and all rotation records in order. A signature after a
rotation: `AXS2` ‖ u32be(length) ‖ JCS(`{ inception, rotations }`) ‖ signatures by the current set (as in `AXS1`).
The verifying party MUST check that the first set gives the did, that each rotation is to the declared set and signed by
it, that the numbers are consecutive, and that the signatures are made by the last set in the history. The signature
itself proves that the current set belongs to this did: there is no need to ask anyone.

**Signatures by a former set.** What was done before the rotation stays valid: history is not lost. Having learned of a
rotation (from any signature with a history or from a record in the journal), the verifying party:
- MUST NOT accept an envelope (spec 10) — a live message — signed by a former set;
- MUST NOT accept an object that carries its own time (record — `created_at`, quote and passport — `issued_at`,
  offer — `created_at`, acceptance — `accepted_at`, network transaction — `at`) signed by a set
  that had already been rotated out by that time;
- in a journal (spec 02), after the rotation record, MUST NOT accept records signed by a former set,
  whatever time they carry. A thief cannot forge the past: a backdated record is a fork.

A rotation SHOULD be published as an `accord.keys.rotated` record in the participant's own journal: subscribers learn of
it at once. The set used to encrypt to a recipient is the last known one; data sealed before the rotation is opened by
the owner with the former secrets, so they SHOULD be kept.

**A risk remains:** anyone who has not yet learned of the rotation will accept a signature by the former set. That is
why a rotation is delivered by subscription rather than waiting until someone asks about it.

- The `accord.keys.rotated` record MUST be public (section 02).
- A participant connected to the network SHOULD immediately announce the rotation to the network with a `keys.rotate`
  transaction (section 12 §Key rotation): the network checks signatures against the rotations recorded in its state, not
  against a node's memory.
- Implementations of every kind of participant MUST provide a key rotation command (`keys rotate` in the reference one).

## Decisions on lookup and delegation (ADR 0030)
- **Journal by did.** There is deliberately no global "did → address" registry: it would become a center that could be
  switched off or subverted. The address is learned from a link to the participant (section 10 §Introduction by link),
  from the accreditation (`url`), from an indexer's results and from a quote. One source is enough: everything after
  that is verified by signature.
- **Delegation.** The protocol does not transfer the right to sign to another did. An AI agent is a person's program,
  the keys are with the person; limits for the AI are set by the gateway (the person's confirmations, AI connection
  keys). For a deal, a party gets a one-time role key (section 05) — this is exactly the narrow right "for this deal
  only". Acting for another person is done by power of attorney (section 04 §Deal by power of attorney, ADR 0096): the
  representative signs with its own key, and the agreement names the principal.

## Organization staff (v0, ADR 0063)
A courier at the door, a cashier at the counter, a technician on a call sign for the organization: the meeting (ADR
0026) and the deal's facts. The organization's key MUST NOT get onto their devices: a stolen phone would give away
everything. The protocol does not transfer the right to sign to another did (§Decisions on lookup and delegation).
- **A role key per assignment.** The organization's node hands the staff member's device the one-time key of its role in
  one deal (section 05, `payment.keys`). With this key the device signs the meeting and the facts just as the node
  itself would. Verifying parties need nothing new: the signature is the same as that of a party to the deal.
- **A staff member** is a device did in the node's private list. The device subscribes with the `staff.watch` stream
  (the envelope is signed by its key); the node MUST refuse a did that is not on the list.
- `staff.assign { tasks: [{ escrow, role, key, peers, task? }] }` — assignments. `key` is the secret of the role key (32
  bytes, base64url), sealed for the staff member's did (section 02 §Private records); `peers` are the deal's role keys;
  `task` is the task for the staff member, in a format set by the organization. On subscription the node MUST
  immediately send all active assignments, and new ones at the moment they are issued. The device MUST check that the
  key from the secret matches `peers[role]`, otherwise the assignment is discarded.
- `staff.release { escrow }` — the assignment is withdrawn: the deal is closed, handed to another staff member, or the
  staff member was removed. The device MUST erase the key.
- The staff member submits a fact to the network over their own connection: the transaction is signed with the role key
  (section 12), and there are no hidden amounts in such a fact. Facts with hidden amounts are submitted by the node.
- **Risk.** An issued key cannot be revoked: it is the key of the deal. A stolen device gives only the open assignments
  on it, and only within the role. The node receives every fact of its deals from the network at the moment it is
  recorded (section 12) and can open a dispute. Which staff member handled the deal is known only to the organization.

## Device agents (v0, ADR 0110)
An appliance, a vehicle or a bot is a participant with its own key. It makes deals for its owner as a representative:
under a power of attorney (section 04 §Deal by power of attorney) and with an allowance (section 12). Counterparties need
nothing new. The owner's agent takes part only in the messages below; purchases do not need it.
- **Pairing.** `device.pair { code?, url }` → `device.pair { ref, key, pay_to, services }`. `code` comes with the device; a
  device without an owner MUST refuse a wrong code, and a device with an owner — anyone but the owner. `url` is the
  owner's address; `key` and `pay_to` are for a new allowance named `ref`.
- **Permission.** `device.grant { sealed }`: `{ name, policy, power, allowance, ref, place }` — the rules, the power of
  attorney with the owner's address, the allowance id and where to deliver. A new permission replaces the previous one.
- **Rules** (`policy`): an ordered list `{ name, service, filters?, sellers?, mode, max?, limits? }`, where `service` is a
  sphere profile without a version, `filters` are conditions of section 03 on the offer found, and `mode` is `auto`, `ask` or
  `refuse`; the first rule that fits applies. Also overall `limits`, `otherwise` (`ask` or `refuse`) and the term `until`.
  A rule with `auto` MUST have `max` per order and a limit per period (its own or the overall one). Above them the device
  asks. It counts an order against the limits before concluding the deal.
- **Questions.** `device.watch { url }` (the owner's subscription) → `device.status { needs?, questions?, notices? }`: on
  subscribing — recent orders and all open questions, then every change at the moment it happens. A question
  `{ id, need?, title, why, says?, details, amount?, pay? }` MUST stay with the device until answered.
- `device.answer { question, ok, allowance? }`: a "yes" to an order comes with an allowance opened to `pay` for `amount`. The
  owner's agent MUST give the same answer to a repeated question. If the offer has changed for the worse meanwhile, the
  device asks again; an unused allowance is closed by the owner.
- **Problems.** `device.problem { need, reason, confirm? }` (from the owner) → `{ title, fee, question }`: without `confirm` only the
  arbiter's fee is named and nothing changes. With it, and also when the device itself finds a problem, the device stops the payout by the fact
  `disputed` at once; the question about the dispute has the fee as its `amount`. The device puts the allowance opened for it into
  the deal as the deposit of its role and opens the case. The state is in `needs[].problem`.
- `device.hello { url }` — the device is online: the owner's agent subscribes again. There is no polling on either side.
- **Taking back** is `document.revoke` for the power of attorney: the allowances under it close (section 12), and
  counterparties refuse new deals.
- The network guarantees the amount and the power of attorney guarantees the spheres and the term. Following the rules and
  protecting the key are the responsibility of the device's maker.

## Open questions
None.
