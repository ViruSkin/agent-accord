# 0002. First sphere: commerce with delivery

- Status: accepted
- Date: 2026-11-23

## Context

We need a first sphere in which the core is tested by an end-to-end scenario.

## Decision

The first sphere is **shops: selling goods and delivering them** (the `commerce` profile).

- A shop registers with an indexer: first the shop profile, then a catalog
  of products with attributes.
- The buyer's agent searches the indexer for products by attributes and receives the matching
  listings together with the shops' data.
- The agent itself chooses whom to buy from and concludes a **three-party agreement**:
  buyer, shop and carrier.
- The carrier may be a separate participant or belong to the shop. In the latter
  case one participant fills two roles in the agreement.
- The arbiter, insurer and verifier are not part of the first version.

## Consequences

- The core must support multi-party agreements and roles (section 04).
- The price and stock held by the indexer may be out of date, so before the agreement the agent
  gets a quote directly from the shop and the carrier.
- Without an arbiter, the protocol does not resolve disputes in the first version. The settlement
  mode has to take this into account.
