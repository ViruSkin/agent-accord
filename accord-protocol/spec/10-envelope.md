# 10. Messages and envelope

Decision on the channel: `accord-project/decisions/0003-channel.md`.

## Purpose
How participants pass messages to each other: registration, search, quotes,
offers. Every message is a **signed envelope**. It is verified in the same way
whatever channel it came by.

## Envelope and record — the difference

| | Record (02) | Envelope (10) |
|---|---|---|
| What it is | A fact in the author's journal | A message from one participant to another |
| Lives | Permanently, in the journal | Until `expires_at` |
| Addressee | Everyone or those listed | Exactly one recipient `to` |
| Example | A listing, an acceptance of a deal | "Give me a quote", "here are the search results" |

If a message carries records (for example, a shop passes listings to an indexer),
they are in `body` in full, with their own signatures, and are verified separately.

## Fields (v0)

| Field | Purpose |
|---|---|
| `v` | Format version, currently `0` |
| `id` | 16 random bytes, base64url without padding (22 characters) |
| `from` | Sender, did |
| `to` | Recipient, did; `null` only in a portion for all subscribers of a journal (§Channels) |
| `type` | Message type, `[a-z0-9._-]` |
| `reply_to` | `id` of the message this is a reply to, or `null` |
| `created_at` | Creation time, RFC 3339 in UTC |
| `expires_at` | Expiry time, RFC 3339 in UTC |
| `body` | Content, Accord data (integers only) |
| `sig` | Sender's hybrid signature (spec 01 §Signature), base64url |

## Signature
- Bytes to sign: `"accord/envelope/v0\n"` ‖ JCS(envelope without `sig`).
- The prefix differs from the record prefix, so a record signature cannot be passed off as
  an envelope signature, or vice versa.

## Verification
The recipient MUST check:
1. the structure: all fields are present, there are no extra ones;
2. the signature of `from`;
3. `to` is the recipient itself (the only exception: a portion for all subscribers inside one's own subscription);
4. the times: `expires_at` is later than `created_at`, the lifetime is no more than **1 hour**, the message
   is not expired and not from the future, with a tolerance for clock skew (2 minutes
   by default);
5. **replay**: the pair (`from`, `id`) has not been seen before the message's expiry. A recipient that keeps the pairs only
   in memory MUST refuse messages created before it started: what it had seen before that is forgotten.

The default lifetime is 5 minutes.

## Channels (draft)

**HTTP version.** Authenticity, addressee, times and replay protection are in the signed envelope, not in the channel,
so the protocol hardly depends on the HTTP version.
- Every participant MUST accept HTTP/1.1 — it is the common version on which any two will agree. HTTP/2 and
  HTTP/3 (QUIC) — MAY, in addition.
- HTTP/3 SHOULD be enabled at the entry point (reverse proxy, CDN) for participants accessed from phones and for serving
  storage files (section 13): the connection survives a change of network, and packet loss does not hold up other
  requests.
- **Early data (0-RTT TLS 1.3 / QUIC)** is permissible only for the immutable `GET /blob/<digest>`. Requests
  that change state — `POST /accord/v0/messages`, `POST /blob/…?token=` and any others — MUST NOT be accepted in
  early data: the response is `425 Too Early` (RFC 8470), and the client repeats after the handshake. Reasons: the
  replay check (item 5) protects only if all the participant's instances share one store of (`from`, `id`) pairs; the
  response to the message would go to whoever replayed it; a one-time upload token would be burned; early data has no
  forward secrecy.
- A proxy or CDN that accepts early data on behalf of a participant MUST pass on the header `Early-Data: 1` so that the
  participant can answer `425`.
- If a participant runs as several instances, the replay check (item 5) MUST see all (`from`, `id`) pairs
  accepted by any instance during the message's lifetime.
- **`409` to one's own message** means that a message with this `id` has already been accepted. The sender SHOULD NOT
  repeat the action under a new `id`: it learns the outcome by subscription or from a reply with `reply_to`.

- **HTTP API.** `POST /accord/v0/messages`, the body is an envelope in JSON,
  `Content-Type: application/accord+json`. A synchronous reply is an envelope in the response body
  (`200`). If the reply will come later — `202` without a body.
- **WebSocket** (`/accord/v0/ws`). One text frame is one envelope in JSON. A participant that offers subscriptions MUST
  accept WebSocket over HTTP/1.1: over HTTP/2 (RFC 8441) and HTTP/3 (RFC 9220) it is not supported everywhere.
  - A frame that fails verification closes the connection (code 1008).
  - **Journal subscription:** the subscriber sends `accord.log.subscribe` `{ from_seq }`. The participant
    immediately answers `accord.log.push` `{ records, head }` with the history from `from_seq` (the batch
    may be empty), and then sends `accord.log.push` with **each new record** at the moment it
    appears.
  - A participant MUST send a long history in several batches in order: each envelope within the size limit
    (below); a single record larger than the limit goes in a batch of its own.
  - The subscriber MUST verify each batch as a continuation of the known head (section 02). Until it has the record of `head`, it does not know the latest records, so it MUST NOT rely on its view yet
    (for a journal of accreditations or passports: a revocation may be in the next batch).
  - **A portion for all subscribers.** After the first portion a participant SHOULD sign a new record of its journal once and send the same envelope to every subscriber: `to: null`, `reply_to: null`, type
    `accord.log.push`. A root signature takes a good part of a second, so with an envelope for each subscriber the last one would learn of a revocation much later than the first. A private record goes in it as a redacted
    record to those who are not to see it; what differs by subscriber is signed for each content. A subscriber MUST accept `to: null` only on the connection of its own subscription, after the first portion addressed to it, and
    MUST check the records as a continuation of the known head; anywhere else such an envelope MUST be refused.
  - **Events of any other subscription** (the first `accord.log.push`, `*.watch` events) carry `reply_to` = the `id` of the subscription
    envelope. The subscriber MUST discard an event with a different `reply_to` and close such a subscription: otherwise
    an event of another subscription to the same participant would be taken for an answer to this one.
  - If the connection breaks, the subscriber does not know about events. It MUST treat its view
    as stale and SHOULD reconnect by itself, at once and then with a growing pause, continuing from its own head (ADR 0111).
    An `accord.error` in answer to the subscription or a batch that fails verification is final: the subscriber
    SHOULD NOT repeat the same subscription.
  - The serving side SHOULD ping (RFC 6455) a connection idle for up to 30 seconds. A subscriber that has seen pings and
    then hears nothing for 75 seconds SHOULD consider the connection broken.
- **Principle: events are delivered, not polled.** Participants SHOULD NOT
  periodically re-ask about state. Whoever an event happens to notifies
  the subscribers itself. The protocol has no requests of the form "what state is X in?": on
  connection a subscription immediately sends the current state, then the changes.
- **Inbox.** For someone who is offline: envelopes wait on the node until
  `expires_at` and are collected with an HTTP request. The request format comes later.
- A participant MUST limit the size of a message while reading it, not after (1 MiB as a guideline), and the number of open
  connections and subscriptions. An unexpected internal failure is answered with `internal` without its text.

## Errors
An error is a signed reply of type `accord.error`, body `{ code, message }`. v0 codes:
`unknown_type`, `bad_request`, `not_found`, `forbidden`, `conflict` (already done or contradicts the state),
`expired` (the term of the quote or offer is over), `chain_mismatch` (the journal does not continue the known head, 02
§Fork), `payment_required` (a search or query subscription without payment or a pass, 03 §Search subscription),
`unavailable` (the participant cannot fulfill the request right now: there is no connection to the network or to a
service it needs; repeat later), `internal`. Spheres MAY add their own codes with the sphere's prefix or from their
profile; the recipient reads an unfamiliar code as `bad_request`. If the envelope failed verification, a signed reply is
impossible. HTTP then answers `400` (`409` — replay, `413` — too large) with the body `{ errors }`.

## Introduction by link (v0)
Every participant serves a signed card at `GET /.well-known/accord.json`:
`{ v: 0, did, role, name, endpoints: { messages, ws }, docs, sig }`.
Signature: `"accord/info/v0\n"` ‖ JCS(without `sig`).
- With a link to the participant this is enough to learn its did and start communicating.
- The signature of the card also gives the participant's key set. A sender that is to seal something for a participant whose verified key set it does not
  have MUST first get the card, verify it and check that its did is the expected one.
- A participant cannot be impersonated with a card: all further communication is signed messages from that did.
- v0 roles: `accreditor`, `verifier`, `indexer`, `node`, `arbiter`, `insurer`, `storage`, `ledger`, `gateway`.

## Test vectors
[../test-vectors/v0/envelopes.json](../test-vectors/v0/envelopes.json)

## Catalog of core message types
Spheres add their own types (with the sphere's prefix); the core does not know them. The reply to any request MAY be
`accord.error`. A "subscription" is a message over WebSocket after which events come by themselves (§WebSocket).

| Request → reply | Section | Purpose |
|---|---|---|
| `accord.log.get` → `accord.log.records` | 02 | A journal page (private records as redacted records) |
| `accord.log.subscribe` → `accord.log.push` | 02, 10 | Journal subscription over WebSocket |
| `accord.schemas.get` → `accord.schemas` | 03 | A participant's schemas |
| `indexer.schemas` → `indexer.schema_list` | 03 | An indexer's schemas |
| `indexer.admission` → `indexer.admission_rules` | 03 | Admission rules for records |
| `indexer.pricing` → `indexer.pricing.list` | 03 | Pricing of the search subscription |
| `indexer.pass` → `indexer.pass.issued` | 03 | A search pass to its holder (signed with the `holder` key) |
| `indexer.free` → `indexer.pass.issued` | 03 | This hour's free share for a person: `{ person }` — an anonymous proof of a passport (ADR 0118) |
| `indexer.register` → `indexer.receipt` | 03 | Registration with an indexer, signed receipt |
| `indexer.watch` (subscription) | 03 | A participant gets events about its records from the indexer (receipts) |
| `indexer.search` → `indexer.results` | 03 | Search, signed response |
| `indexer.query.watch` → `indexer.query.watching`, `indexer.query.match`, `indexer.query.closed` | 03 | A standing query: anything new comes immediately; closing of the subscription by the indexer is an explicit event |
| `indexer.reviews.watch` → `indexer.reviews.push` (subscription) | 07 | Reviews about a participant: past ones immediately, new ones at the moment of acceptance |
| `indexer.fork` → `indexer.fork.accepted` | 02 | Fork proof for an author's journal (from anyone) |
| `indexer.review`, `indexer.reviews` → `indexer.review_list` | 07 | A review to the indexer; reviews about a participant |
| `indexer.where` → `indexer.where` | 03 | The present address of a participant whose records the indexer serves |
| `indexer.remove` → `indexer.removed` | 03 | A court warrant to remove records at an indexer (from anyone) |
| `staff.watch` → `staff.assign`, `staff.release` (subscription) | 01 | A staff member's device: role keys of the assigned deals and their withdrawal |
| `device.pair`, `device.grant`, `device.answer`, `device.problem` (from the owner), `device.hello` (from the device); `device.watch` → `device.status` (subscription) | 01 | A device agent and its owner: permission, questions, orders |
| `node.quote.request` → `node.quote` | 04 | Quote |
| `agreement.propose` → `agreement.accept`; `agreement.complete` → `agreement.stored` | 04 | Offer, acceptance, complete agreement |
| `verifier.apply` → `verifier.application`; `verifier.watch` (subscription) | 09 | Application for a passport and the decision on it |
| `verifier.copies` → `verifier.copies.issued` | 09 | Copy batch of a passport to the holder's one-time keys |
| `accreditor.apply` → `accreditor.application`; `accreditor.watch` (subscription) | 09, 06 | Application for accreditation (verifier, arbiter) and the decision on it |
| `accreditor.address` → `accreditor.address` | 06 | An arbiter tells its accreditor where it is now |
| `accord.credential.request` → `accord.credential.present` | 09 | Request for and presentation of a passport |
| `verifier.user_credential` → `verifier.user_credential.issued` | 14 | A user credential to the key of the person's device: `{ credential, device }` → `{ sealed: { user_credential }` |
| `ap2.surface.watch` (stream: `ap2.surface.hello`, then `ap2.surface.request`), `ap2.surface.answer` → `ap2.surface.answered` | 14 | The person's device at the gateway: delegation requests and signed mandates |
| `accreditor.anchor` → `accreditor.anchor_value` | 09 | Reputation anchor by document: `{ sphere, blinded }` → `{ evaluated }`, blindly (OPRF) |
| `accord.document.fetch` → `accord.documents` | 09 | A holder collects its documents |
| `power.deal` | 04 | A representative tells the principal about a deal made with their money |
| `arbiter.moved` → `arbiter.moved` | 06 | A side's new address, for the arbiters of its deals |
| `arbiter.where` → `arbiter.where` | 06 | Where another side of the deal is now, for whoever holds the arbiter's quote or acts in a deal with it |
| `arbiter.dispute`, `arbiter.evidence` → `arbiter.case`; `arbiter.watch` (subscription) | 06 | A case with the arbiter and its progress |
| `accord.paid` → `accord.paid` | 12 | The payer tells where the note is (§Light wallet) |
| `issuer.fund` → `issuer.funded`; `issuer.cashout` → `issuer.cashed` | 12 | Payment from an issuer account and withdrawal to the account (§Issuer account) |
| `audit.disclose` → `audit.shares` | 11 | Disclosure of a share by warrant |
| `audit.tagkey` → `audit.tagkey` | 11 | A participant's audit tag key, sealed for it (spec 11 §Search by person) |
| `storage.put` → `storage.upload`; `storage.mirror` → `storage.mirroring` | 13 | File upload; journal mirror |
| `storage.release` → `storage.released` | 13 | The owner ends its storage of a file early |
| `storage.log.get` → `storage.log.records`; `storage.log.subscribe` → `storage.log.push` (subscription), end — `storage.log.closed` | 13 | An author's journal from a mirror |
| `storage.sealed` → `storage.sealed.stored` | 13 | Sealed copies of private records for the addressees |
| `storage.remove` → `storage.removed` | 13 | A court warrant to remove files and mirror records (from anyone) |
| `storage.possession.subscribe` → `storage.possession.push` (subscription) | 13 | Proofs of storage of a file: `{ blob, owner? }` — past ones immediately, new ones at the moment they appear |

Core journal record types: `accord.schema`, `accord.keys.rotated`, `accord.review`, `accord.review.claim` (private, 07
§Trust circle), `accord.review.hidden` (07 §Hidden review), `audit.disclosed`, `accord.storage`, `storage.removed` (13
§Removal by court decision), `indexer.removed` (03 §Removal by court decision), and the responses `response.comment`,
`response.reaction`, `response.check`. The `ledger.*` messages belong to the former network simulator (`accord-ledger`);
the Accord Network has its own transactions (section 05, `accord-chain`).

## Decisions (ADR 0030)
- **Private data in a message** is sealed values in the body (section 04 §Private terms): what is encrypted is what is
  private, not the whole envelope, so that verifying the signature does not require decryption.
- **Address by did** — without a global registry (section 01 §Decisions on lookup and delegation).
