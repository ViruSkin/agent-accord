# 0003. Channel: HTTP API and WebSocket

- Status: accepted
- Date: 2026-11-23

> A **channel** is the way nodes, agents and indexers pass messages to one
> another. It is not the delivery of goods. The word "transport" used to stand here; it was
> dropped to avoid confusion with delivery.

## Context

Most of the exchange is request–response: registration, catalog publication,
search, quote, signing. But part of the exchange must happen in real time:

- negotiations with quick counter-offers;
- reserving goods during checkout;
- price and stock changes (shop → indexer, indexer → subscribed agent);
- delivery tracking (carrier statuses).

## Decision

1. **The protocol describes messages, not the channel.** Every message is a signed
   envelope. It is verified the same way whatever path it arrived by.
2. **The base channel is HTTP API + JSON.** Every node and indexer MUST support
   it. It covers registration, publication, search, quotes, offers and acceptances.
3. **Real time is WebSocket**, carrying the same envelopes. Support for it is OPTIONAL.
   It is used for negotiation sessions, change subscriptions and delivery statuses.
4. **If WebSocket is unavailable** (the participant is offline, a mobile client), an
   inbox is used: events wait at the node and are collected by an HTTP request.

## Addendum (2026-11-23): no polling

Events are delivered over WebSocket to subscribers the moment they appear. Periodic
checks and "has anything changed" polling are not used. The first application is subscription
to journals (spec 10): the indexer learns of a passport revocation at once.

## Consequences

- One and the same library of envelopes and signatures works over both channels.
- The socket does not become a source of truth. Significant events (an acceptance, a fulfillment fact)
  still end up in the journals.

## Alternatives considered

- **HTTP with polling only** — simple, but polling brings delays and extra load.
- **SSE** — fine for one-way subscriptions, but not for negotiations.
- **gRPC** — harder for third-party implementations and browsers.
- **libp2p** — suits serverless P2P, but is excessive for the first version.

## Addendum (2026-11-28): HTTP versions and early data
- **HTTP/1.1 is mandatory for everyone**; HTTP/2 and HTTP/3 come in addition. Protection is in the envelope, so the HTTP
  version is a deployment matter. HTTP/3 is enabled at the entry point (proxy, CDN) for phones and for serving storage
  files.
- **Early data (0-RTT) is only for immutable `GET /blob/…`.** For messages it is dangerous: a replay through another
  instance of the participant would slip past the replay check, the replayer would get the response, and a one-time upload
  token would be burned. Such requests therefore get `425 Too Early`, and the proxy passes `Early-Data: 1` (RFC 8470).
- Several instances of a participant share one store of (`from`, `id`) pairs for the replay check.
- **Subscriptions** use WebSocket over HTTP/1.1: over HTTP/2 and HTTP/3 it is not supported everywhere.
