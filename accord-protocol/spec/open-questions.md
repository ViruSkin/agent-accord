# Open questions

The consolidated list. A resolved question is moved to an ADR (`accord-project/decisions/`) or to the text of the
specification and struck out here with a link. The review before draft 1.0 is ADR 0030; the check of the specification
against the code is ADR 0035. Section 12 "Accord Network" is written: there are no questions blocking the draft.

## Resolved
- [x] ~~Signature algorithm~~ → hybrid Ed25519 + ML-DSA-87, plus SLH-DSA for roots (ADR 0019)
- [x] ~~Participant identifier format~~ → did:accord — a hash of the key set (ADR 0019); key rotation (ADR 0022)
- [x] ~~Canonical serialization of records~~ → JCS, integers only (ADR 0007)
- [x] ~~Meta-schema~~ → 03 §Meta-schema v0
- [x] ~~Private records in the journal~~ → 02 §Private records: a redacted record in place of the record (ADR 0029)
- [x] ~~How to find an address and journal by did~~ → without a global registry: a card by link, accreditation, indexer
  (01, 10, ADR 0030)
- [x] ~~Channel~~ → HTTP and WebSocket (ADR 0003, section 10)
- [x] ~~Format of the signed envelope~~ → section 10
- [x] ~~Encryption for the recipient~~ → sealed values in the body (04); the whole envelope is not encrypted (ADR 0030)
- [x] ~~Catalog of core message types~~ → 10 §Catalog
- [x] ~~Delegation model~~ → the protocol does not transfer signing; limits for the AI are the gateway; a role key per
  deal (01, ADR 0030)
- [x] ~~Query language for the indexer~~ → 03 §Search
- [x] ~~Indexer honesty~~ → receipts, signed responses, verifiable order, omission proof (03, ADR 0025)
- [x] ~~Abstraction of payment systems~~ → escrow plan and condition language (05)
- [x] ~~Publicity of transactions and privacy~~ → shielded wallets, only issuance and redemption are open (ADR 0009)
- [x] ~~Meeting proof~~ → near channel, `near` (05, ADR 0026); entry with a document (09, ADR 0027)
- [x] ~~Real-time subscription to journals~~ → 10 §WebSocket
- [x] ~~Where a person's journal lives when offline~~ → at their gateway (02, ADR 0030)
- [x] ~~Consequences of a fork~~ → 02 §Fork (ADR 0030)
- [x] ~~Storing the state tree~~ → tree nodes are stored, and after a block only the affected leaves are recomputed (12
  §State root, ADR 0031)
- [x] ~~Proof of double voting~~ → `validator.equivocation`: the role is removed, the stake is slashed (12
  §Equivocation, ADR 0034)
- [x] ~~Forks in the implementation~~ → an indexer finds the proof itself and accepts it from others, and serves it
  instead of the records (02, 03)
- [x] ~~Order of collecting signatures~~ → 04 §Message exchange
- [x] ~~Counteroffers and cancellation~~ → haggling by quotes, cancellation by term (04, ADR 0030)
- [x] ~~Arbitration~~ → 06; tariffs by brackets (ADR 0024)
- [x] ~~Registry of sphere profiles~~ → no central registry, the version is in the name (08, ADR 0030)
- [x] ~~Audit by the state~~ → audit copy and warrant (11, ADR 0023)
- [x] ~~Design of the network and its normative description~~ → section 12 "Accord Network", test vectors `chain.json`
- [x] ~~Structure of the network state~~ → the state root is a sparse Merkle tree with normative leaves (12, ADR 0031)

- [x] ~~An indexer reads an author through a mirror~~ → on a broken subscription it goes to the mirror (03 item 8)
- [x] ~~Private records for addressees when the author is offline~~ → sealed copies with hidden recipients (13)
- [x] ~~Partial fulfillment and stages~~ → 05 §Stages, example — the works profile (ADR 0036)
- [x] ~~Atomicity of a composite order~~ → 04 §Composite order: confirmation by all, the boundary is the start of
  fulfillment (ADR 0038)
- [x] ~~AP2 recurrence frequency (`frequency`)~~ → 14 §Constraints: by calendar dates; recurring payments — 05 (ADR
  0037)
- [x] ~~The anonymous limit list on a large network~~ → 12 §Anonymous sender: a tree with stored nodes, roots in a
  two-minute window
- [x] ~~An organization's report on its turnover~~ → 11 §Turnover report: payout notes in the network, verification by
  leaf proof; completeness — by warrant (ADR 0049)
- [x] ~~Profile version in a concluded deal~~ → 08 §Profile versions: a deal lives by the version it was concluded with;
  migration is by a new agreement of all parties (ADR 0050)
- [x] ~~Finding a person's transactions by warrant~~ → 11 §Search by person: random tags by sets of k auditors, a search
  warrant (ADR 0051); correctness of the tag in the transaction — together with post-quantum proofs
- [x] ~~Several jurisdictions~~ → 11 §Jurisdictions: each has its own auditors, threshold and currencies; copies by
  jurisdiction (ADR 0052); the copy for the currency's country on shielded transfers — together with post-quantum proofs
- [x] ~~Reviews without linking the author to purchases~~ → 07 §Anonymous review: signature with the role key, deal key
  binding (ADR 0053)
- [x] ~~Spam and junk records~~ → 03 §Admission rules: public rules, limits per person by anchor, bond (ADR 0054)
- [x] ~~Economics of indexers~~ → 03 §Search subscription: public pricing, a pass to a one-time key (ADR 0055)
- [x] ~~Proof of storage without a request~~ → 13 §Proof of storage: contract deadlines, a challenge from the network
  beacon (12 §Beacon, ADR 0056)
- [x] ~~Rating manipulation through deals between one's own dids~~ → 07 §Person's vote: a tag under the anonymous limit
  circuit, one person — one vote (ADR 0057)

## Open: privacy
- [x] **Unlinkable passport presentations** (09 §Unlinkability, ADR 0065): a copy batch of a passport to the holder's
  one-time keys, one copy — one verifying party; on ordinary hybrid signatures, post-quantum. Limitation: a revocation
  names the copies together.
- [x] **An anchor without disclosing the document number** (09 §Reputation anchor, ADR 0067): OPRF per RFC 9497, the
  input is blinded — the accreditor does not see the number, unconditionally.
- [ ] **Post-quantum anchor key** (09 §Reputation anchor). The secrecy of the sphere key rests on the discrete
  logarithm: a quantum accredited verifier could compute it and try numbers by brute force. A post-quantum OPRF is
  needed. There is no standard; as of 2026-12-16 there is only research: LeOPaRd (lattices, ePrint 2024/1615), AESOP (on
  AES, SHA-256 and ML-KEM, ePrint 2026/3223), an OPRF on "Crypto Dark Matter" (ePrint 2026/533, IEEE S&P 2026) and
  prototypes. CFRG has no draft of a post-quantum OPRF; the hybrid PAKE draft (draft-vos-cfrg-pqpake) calls it a gap. We
  are waiting for one of them to reach CFRG.
- [x] **Unlinkable payment for search** (03 §Search subscription, ADR 0066): the deal is conducted by a one-time
  identity — the pass key — and paid from a one-time wallet with an anonymous limit on the owner's passport. A blind
  signature is not needed.
- [x] **Hiding a review's author from the subject of the review too** (07 §Hidden review, ADR 0064): a ticket for a
  closed deal in the participant's tree; the review proves the ticket under the `person` circuit without naming the
  deal. The proof is on UltraHonk; post-quantum security is a general question, below.

## Open: economics and protection
- [x] ~~Collusion of real people in reputation~~ → 07 §Trust circle: reviews by one's own people weigh more, anonymous
  ones are recognized by a private mark (ADR 0059)
- [x] ~~Fixed `k` in the person tag~~ → 12 §Person tag: the `person` circuit without a counter, one tag per passport
  (ADR 0060)

## Open: network and money (ADR 0009, 0023)
- [ ] **Post-quantum security of the network's proofs.** UltraHonk rests on elliptic curves: a quantum
  computer could forge a proof (issuing money out of thin air). Openings of amounts and audit copies are already under
  hybrid ML-KEM. We are waiting for mature post-quantum proof systems (hash-based — STARK) of acceptable size. As of
  2026-12-16 there is no hash-based backend for Noir; there are hash-based zkVMs (Magnetar, ePrint 2026/2423) — moving
  to one would mean rewriting the circuits, not replacing the backend.
- [x] **Issuers of one currency** (12 §Issuers' money, ADR 0068): one currency — an issuer mark in a note would link
  transfers; when an issuer leaves, its position goes with the reserve to a successor (`issuer.succession`,
  `issuer.assume`); a shortfall is visible in the network. Who covers it beyond the stake and how banks settle with each
  other (through a central bank or directly) is a matter of law and the regulator; the protocol does not care.

## Open: AP2 (14, ADR 0033)
- [x] **Binding AP2 v0.2 to A2A** (14 §A2A, ADR 0074). AP2 still has no normative page for v0.2
  (v0.2.0 came out on 2026-04-28), so we take the URI and part keys from its reference implementation and compare the
  URI exactly. When AP2 publishes a binding, check against it.
- [x] **Mandates from a user credential** (14 §Mandates from a user credential, ADR 0069): the verifier issues a
  credential `accord.user.1` to the key of the person's device, and the device signs the mandates (a KB-SD-JWT on top of
  the credential, a request in the style of OpenID4VP). Both signatures are hybrid (`ACCORD-HYBRID`); only closing by
  the agent stays on ES256.

## Open: other
- [x] **Right to erasure** (02): by court warrant at storages (13 §Removal by court decision, ADR 0061) and at indexers
  (03 §Removal by court decision, ADR 0062), with a record of execution in the executor's journal. Copies held by those
  who do not recognize the court, and in other parties' caches, are a question of law, not of the protocol: a warrant
  binds only its addressee.
- [x] **Signatures of organization staff** (01 §Organization staff, ADR 0063): a staff member's device receives from
  the node the role key of one deal (`staff.watch` → `staff.assign`), and `staff.release` on closing; the staff member
  does not have the organization's key.
- [ ] **Distance measurement at the radio level** (UWB) for meetings and entry; entry without connectivity (ADR 0026,
  0027).
- [x] **Meeting without connectivity** (05 §Meeting over the near channel, ADR 0090): a near channel token with no
  lifetime, no earlier than the deal's lock; the plan's deadlines go by the arrival of the fact.
