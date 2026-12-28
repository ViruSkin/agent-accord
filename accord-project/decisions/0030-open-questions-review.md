# 0030. Review of open questions before draft 1.0

- Status: accepted
- Date: 2026-11-28

## Context
The specification's list of open questions had been growing since the start of the project. Some have already been
resolved by code and other ADRs, some are resolved right now by a deliberate refusal. Another team must be able to see
what is really open.

## Decisions
1. **Address and journal by did** — without a global "did → address" registry: it would become a center that can be
   switched off or tampered with. The address is taken from a link (the profile `/.well-known/accord.json`), an
   accreditation, an indexer's results, a quote; authenticity comes from the signature.
2. **Delegation** — the protocol does not pass the right to sign to another did. The AI is the person's program; its
   limits are set by the gateway (confirmations, connection keys). A narrow right for a single deal is a one-time role
   key.
3. **Channel** — HTTP and WebSocket (ADR 0003) are accepted; the catalog of core message types is in section 10.
4. **Private data in a message** — sealed values in the body rather than encryption of the whole envelope: the signature
   is verified without decryption.
5. **Indexer honesty** — closed: receipts, signed responses, verifiable order, omission
   proof (ADR 0025), the agent's comparison of results from different indexers.
6. **The journal of a person who is offline** is kept by the gateway.
7. **Fork** — an indexer should stop returning the author and serve the proof; a verifier may
   revoke the passport; there is no automatic key revocation (the fork may have been made by a thief).
8. **Haggling and withdrawing an offer** — haggling is done by quotes, withdrawal by the offer's expiry; there are no
   separate messages.
9. **Sphere profiles** — without a central registry: a name with a version, the description held by the author; a new
   version is a new name.

## What remains open
The list with reasons is `accord-protocol/spec/open-questions.md`. The main items: section 12 "Accord network" is not
written yet (the network exists in the `accord-chain` code but without a normative description), the post-quantum
security of the network's proofs, legal questions about issuers.
