# 00. Overview

## Roles

- **Participant** — owns an identity and a journal.
- **Agent** — an AI that represents a person: searches, chooses, negotiates.
- **Node** — an organization's program: keeps the journal, answers requests, signs.
- **Indexer** — collects copies of public records, answers searches. Not a source of truth.
- **Verifier** — checks participants and issues passports (person / organization).
- **Accreditor** — maintains the registry of verifiers and arbiters; stakes in its favour are locked in the network (09, 12).
- **Arbiter** — resolves disputes: the agreement names those all parties accept, the network draws one of them when a dispute opens (06).
- **Issuer** — a bank that issues a network currency one to one with the national currency against an attested reserve
  (12).
- **Validator** — an accredited organization that confirms blocks of the Accord Network (12).
- **Insurer** — covers the risk of a deal with a deposit in it (06).
- **Auditor** — a court, tax authority, central bank: discloses a shielded transaction only by warrant and together with
  other auditors (11).
- **Storage** — holds and serves files and a journal mirror on behalf of a participant; it does not need to be trusted
  (13).
- **Gateway** — a person's service for any AI: keys and confirmations stay with the person, the AI acts only with their
  consent (05, 10); for agents that pay via AP2, it issues and checks mandates (14).

Roles are not mutually exclusive: an organization can be a participant, an indexer and an arbiter at once.

## Deal life cycle

```
publication ─► search ─► offer ─► acceptance ─► fulfillment ─► settlement ─► claims
   (02)         (03)     (04)        (04)          (05)           (05)        (07)
                                                    └──► dispute ─► arbitration (06)
```

Money, escrow and document use are executed by the Accord Network (12); the state sees shielded transactions only by
warrant (11).

## Layers

1. **Core** — identity, records and journals, indexers, agreements, fulfillment attestations,
   arbitration, claims. Knows nothing about spheres.
2. **Sphere profiles** — data schemas, rules for confirming fulfillment, payment modes (08).
3. **Channel** — how messages are passed between participants (not to be confused with delivery of
   goods). The protocol describes signed messages, not the channel. Accepted:
   HTTP API + JSON as the mandatory channel, WebSocket for real-time exchange
   (ADR 0003 in `accord-project`, section 10).

## Core invariants

- Every significant record MUST be signed by its author.
- Verifying a record MUST NOT require trust in an indexer or any other intermediary.
- The loss of any indexer MUST NOT lead to loss of data.
- The core MUST NOT contain concepts specific to a particular sphere.

## Open questions
- ~~Format of the signed envelope~~ → section 10.
