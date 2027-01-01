# Package for an independent security review

For outside specialists: what to review, in what order, whom we defend against and what we already know ourselves.
Prepared 2026-12-28. Line numbers are as of that date. There has been no outside review yet; this document does not
replace one.

## In brief
- The stage is a concept: there is no public network and no real money, and formats may change incompatibly.
- The specification is `accord-protocol/spec/`; any mismatch between it and the code is itself a finding.
- The main scope: **money** (the Noir circuits and state transitions) and **signatures** (hybrid keys, their rotation).
- We found and closed holes ourselves: four are in "Found and closed", the later changes are in ADR 0115–0122.

## Found and closed during preparation (ADR 0105)
All four holes are closed, and each has a test. We ask you to review the fixes in particular.

### F1. An outsider could destroy the money in someone else's shielded transfer
- **Before:** the proof was not bound to the ciphertexts from which the recipient learns a note's amount and randomness.
  Anyone who saw the transaction before the block could send the same proof with corrupted notes: the inputs are spent and
  nobody can open the new notes. In an experiment, 400 out of 1000 was being transferred, and the whole 1000 was lost.
- **Now:** all shielded transaction circuits have a public input `binding`, a hash of the sender, the type and the whole
  body; the node computes it itself (`proofBinding`, `accord-chain/src/tx.ts`).
- **Test:** `accord-chain/test/shielded.test.ts`, "someone else's proof cannot be sent…".
- **What to look at:** whether everything that affects the money is in the hash; whether the input is bound by the proof
  (see `assert(binding == binding)` below).

### F2. A validator could vote twice after a restart
- **Before:** votes and the locked block lived in memory.
- **Now:** they are written to disk before sending, and after a restart what was written is repeated
  (`accord-chain/src/consensus.ts`, `ConsensusMemory`).
- **Test:** `accord-chain/test/consensus.test.ts`.
- **What to look at:** continuing from the recorded round; loss or corruption of the `consensus.json` file; two nodes with
  one key.

### F3. The amount in an act could be changed at the end of the objection period
- **Before:** the objection period was counted from the first fact, but the amount was taken from the last one. A second
  act with an amount equal to the whole deposit would arrive in the last second.
- **Now:** the network accepts a fact with an amount from a role only once (`namesAmount`,
  `accord-core/src/fulfillment.ts`, ADR 0106).
- **Test:** `accord-chain/test/pescrow.test.ts`.

### F4. A person signed an act, but a different amount could go to the network
- **Before:** the meeting proof covered the act but not the hashes of the amounts in the same fact.
- **Now:** `about` is computed over the act and the hashes of the amounts together, and the network checks it
  (`cosignedSumsErrors`, ADR 0107).
- **Test:** `accord-core/test/fulfillment.test.ts`, `accord-e2e/test/rental.test.ts`.

## Known limitations (not findings)
- **Post-quantum security of the money.** Signatures and encryption are hybrid, but UltraHonk relies on elliptic curves:
  a quantum computer could forge a proof. We are waiting for a post-quantum proof system.
- **The reputation anchor** is an OPRF on the discrete logarithm, and for the same reason it is not post-quantum.
- **The audit copy** may not match the transaction: the network checks only its structure, and the auditors see a mismatch
  when they open it (spec 11).
- The rest is in `accord-protocol/spec/open-questions.md`.

## Whom we defend against

| Adversary | What it can do | What it must not be able to do |
|---|---|---|
| A party to a deal | lie, stay silent, go offline, replay messages | take money outside the plan, forge the other party's fact |
| A network observer | see all blocks and transactions | learn amounts or parties, link one person's transactions |
| Up to a third of the validators | any behavior, collusion | get two decisions at one height, execute an invalid transaction |
| More than a third of the validators | stop the network | issue money without a proof unnoticed by other nodes |
| An issuer | issue within its reserve | issue beyond the reserve, see what the money was spent on |
| A verifier | issue passports | link presentations from its copy batch without colluding with the verifying parties |
| Fewer than `k` auditors | keep their shares | open a copy of a transaction |
| An indexer, a storage | withhold, delay | alter a record or the result order unnoticed |
| An AI agent through the gateway | request any actions | spend money without the person's confirmation |

**Out of scope:** compromise of a person's device, coercion, collusion of more than a third of the validators, whether the
real world matches a signed fact (that is what the arbiter and the insurer are for).

## What must always hold
1. The sum of the issuers' positions in a currency equals the money in circulation: open accounts, escrow and the pool
   together.
2. A note is spent once; a note that is not in the tree cannot be spent.
3. An escrow line is claimed only by whoever it was assigned to at locking, and only in the state set by the plan.
4. From the same blocks any node gets the same state hash.
5. There is one decided block per height.
6. A signature is valid only if the signatures of **all** algorithms in the set verify.
7. A signature made with the previous set after a key rotation is not accepted.
8. The signature tag (`accord/<what>/vN`) prevents a signature on one kind of object from being passed off as a signature
   on another.

## Order of review

### 1. Proof circuits — `accord-chain/circuits/*/src/main.nr`, about 700 lines
A mistake here is money out of thin air.

| Circuit | What it proves | What to look at |
|---|---|---|
| `transfer` | input + `pub_in` = output + `pub_out` | sums are added in the field, the terms are `u64`; empty inputs (`in_value = 0`) are not checked against the tree; `pub_asset` is open only on deposit and withdrawal |
| `lock` | notes → change and up to 4 lines | the link between `total_out` (field) and `caps` (`u64`); the hidden condition `cond` |
| `claim`, `claimtax` | line → payout, remainder, tax | `mode`, `src_cm = 0`; identical currencies in the rate table; tax rounding |
| `move`, `spend` | line → lines of another deal | who owns the destination lines; the remainder |
| `moveout` | the same through the tree, hiding the source deal | `back = 1` without a preimage of `commit`; the `until` deadline |
| `groupsum` | the sum of the conditions is not below the goal | the same `cond` repeated in the list: does the network check for it |
| `person`, `ratelimit` | one tag per secret and scope (one secret for a person on the roll); at most `quota` per minute | one `secret` in several leaves with different `quota` |

Common to all:
- the Poseidon2 sponge (`hash`): the purpose tag is in the capacity, the input length is not included. Is it enough that
  the number of fields is constant for each tag?
- `assert(msg == msg)` and `assert(binding == binding)`: is an unused public input really bound by the proof in this
  version of Noir and Barretenberg?
- the compiled circuits (`circuits/*/target/*.json`) match the sources.

### 2. State transitions — `accord-chain/src/state.ts`, 1635 lines
- `shielded` (876), `poolSpend` (962), `moveP` (1043), `openP` (1147), `moveOutP` (1243), `claimP` (1268).
- Is every public input checked against the state? A field element is accepted in only one notation — `isFieldHex`
  (`src/zk.ts:34`), but `txProofOk` (`src/node.ts:44`) checks only that it looks like hex: is there a way around it?
- A failed transaction leaves no traces: is everything checked before the first write?
- Lookups in state dictionaries by a key from the transaction (`__proto__`, `constructor`).
- Replay: `seen` keeps a transaction's id until the transaction expires; a transaction from another network.
- Enrolling a passport and tags: `passport.enroll` (657).

### 3. Keys and signatures — `accord-core/src/identity.ts`, 440 lines
- Signature parsing in `sigCheck` (361) and `verifyParts` (279): lengths, extra bytes, the canonical form of the key set.
- Key rotation: the next set announced in advance, `historyErrors`, the time check.
- The cache of verified signatures: can it return "valid" for a different message?
- Key agreement in `kemKey` (414): what goes into the derivation, behavior on an invalid capsule.
- Encrypting a note without naming the recipient (`accord-chain/src/notes.ts`): does the capsule give the recipient away?
- The canonical form (`src/canonical.ts`): the same bytes across different implementations.

### 4. Node consensus — `accord-chain/src/consensus.ts`, `block.ts`, `node.ts`
- Conformance to the Tendermint paper (2018): the rules are marked with the paper's line numbers.
- The decision `commitOk` (`block.ts:62`), changes of the validator list between heights.
- The validator's memory on disk and recovery after a crash.
- Equivocation: `equivocation.ts` checks the signature without the key rotation history; a repeated proposal is not
  punished.
- Denial of service: votes from distant rounds, message size, the transaction queue, the cost of checking a proof.

### 5. Privacy
- What links transactions: time, the deal id, audit tags, the order of notes, the sender's address without the anonymous
  limit.
- The audit copy (`accord-core/src/audit.ts`): Shamir in GF(256), transaction tags and search by person.
- Hidden reviews and the trust circle (spec 07), passport copy batches (spec 09).

### 6. The gateway for AI — `accord-gateway/src/`
- Confirmation by the person: `server.ts`, `gateway.ts`. The owner opens the page by a one-time link that is
  exchanged for a cookie.
- Can text from someone else's record make the agent show the person something other than what is being signed?
- AP2 mandates: `ap2/mandates.ts`, `ap2/jose.ts` (algorithm substitution, a reference to another order).

### 7. Meeting and entry over the near channel — `accord-core/src/proximity.ts`
- Relay: a response time threshold of 30 ms over four challenges is weak protection; precise radio measurement is waiting
  for hardware.

## Cryptography and dependencies

| What | With what |
|---|---|
| Signature | Ed25519 + ML-DSA-87; root keys also SLH-DSA-SHA2-256f |
| Key agreement | X25519 + ML-KEM-1024, HKDF-SHA-256 |
| Encryption | AES-256-GCM (WebCrypto) |
| Proofs | UltraHonk, the BN254 field, Poseidon2 |
| Core libraries | `@noble/curves`, `@noble/hashes`, `@noble/post-quantum` 0.7.1, `canonicalize` |
| Network libraries | `@aztec/bb.js` 5.3.0, `@noir-lang/noir_js` and `noir_wasm` 1.0.0 |

The common proof parameters are in `accord-chain/srs/` (ADR 0178): the first 2¹⁷ points of the Aztec Ignition ceremony and its τ·G₂. Their SHA-256 is checked at every start; `bun run check-srs` in `accord-chain` checks by
pairings that they are the powers of one secret. To check: that τ·G₂ is the one published by the ceremony.

## How to run
```
git clone https://github.com/ViruSkin/agent-accord && cd agent-accord
(cd accord-core && bun install && bun test)     # keys, signatures, documents
(cd accord-chain && bun install && bun test)    # network, circuits, escrow
(cd accord-e2e && bun install && bun test)      # end-to-end scenarios, tens of minutes
```
Reference examples for your own implementation are in `accord-protocol/test-vectors/`.

## What we want to get
- Findings with a severity rating, the conditions of the attack and steps to reproduce, as a test where possible.
- Separately, answers to the questions in the "Order of review" section.
- Mismatches between the specification and the code, even harmless ones.

Whom to look for: for part 1, people who have reviewed Noir circuits; for 2 and 4, specialists in node consensus; for 3,
specialists in applied and post-quantum cryptography. These can be different people: the parts are independent.
