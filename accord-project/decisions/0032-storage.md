# 0032. Storage is a core role

- Status: accepted
- Date: 2026-11-28

## Context
A participant serves its own journal: an organization's node, a person's gateway. This breaks in two cases: the
participant is not online (the gateway is off, the node is down), and there are too many readers (a shop's storefront, a
channel with a large audience — thousands of simultaneous requests bring the node down). Besides, records and deals have
files — photos, videos, documents — which are expensive to store and serve on one's own.

## Decision
A new core role is **storage**: an organization that, for a fee under a contract, holds and serves on the participant's
behalf:
1. **Files by digest.** A file's address is the SHA-256 of its content; serving is plain HTTP with an eternal cache, so
   any CDN or cache serves a copy, and the recipient verifies the digest. There is no need to trust the storage or the
   cache.
2. **Journal mirrors.** The storage subscribes to the author's journal (event-driven) and serves it on the author's
   behalf. Records are signed by the author and cannot be forged; private ones arrive as redacted records — the storage
   does not see their content.
3. **Where the mirrors are** is stated by the author's public record `accord.storage`; the indexer reports mirrors in
   its results.
4. **A reader** takes the longest verified chain from the author and its mirrors: a mirror can lag but cannot lie.
5. **A storage contract** is an ordinary agreement and payment plan: a fee for the term, the storage's deposit, a
   dispute before the arbiter. **Checking is on complaint**, by a single request from the owner or the arbiter, not on a
   schedule (polling is evil).

## Consequences
- The author's node answers only what cannot be served by a copy: quotes and agreements for a specific buyer.
- Several mirrors at different storages: a participant cannot be switched off through a single storage.
- Implementation: the core's `storage.ts`, the `accord-storage` service; the node and the agent have `useStorage`, the
  agent has `readLog`.

## Deferred
- Proof of storage without a request (Proof of Retrievability) — without periodic checks.

## Rejected
- Storage as the source of truth — the truth is with the author (the signature), storage is only a copy.
- Public peer-to-peer storage networks with tokens — we use neither a token of our own nor other networks (ADR 0009).
- The upload signature in an HTTP header — a post-quantum signature does not fit there; uploads take two steps with a
  token.

## Addendum (2026-12-04): the author is offline
- **The indexer switches to a mirror** on the event of its subscription to the author breaking, and continues from its
  own head. Incorrect output from a mirror is the mirror's fault, not the author's: the next source is taken, and the
  participant is not excluded. When the author is back and has introduced itself again, the indexer is with the author
  again. There are no timers.
- **Private records for addressees are sealed copies.** The author sends the mirror every record with
  `visibility: { to }`, sealed for the addressees with **hidden recipients** (no dids in the capsules): the storage
  knows neither the content nor whom it is for. An addressee opens the copy and accepts it only if it is a record signed
  by the author with the same place and `id` as the redacted record in the chain. We do not put the copy as a separate
  file (`/blob`): it must be tied to its place in the journal, and it is simpler for a mirror to serve it together with
  the page.
- Rejected: a cipher under a common key of the addressees (the key would have to be handed out in advance) and separate
  copies for each addressee with their did (the storage would learn who corresponds with whom).
