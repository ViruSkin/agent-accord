# ADR 0086. The deal client is in the core: a node can propose agreements too

**Status:** accepted
**Date:** 2026-12-15
**Related:** ADR 0084 (auctions), spec 04 (agreements)

## Context

Only a person's agent could propose an agreement (collect quotes, send out the offer, collect acceptances, lock the
payment); an organization's node only accepted. But an organization is also sometimes the party that pays first: for
example, a contractor bids in a client's tender and locks a bid deposit.

## Decision

1. **The deal client (`DealClient`) is in the core.** Quotes (the arbiter's included), the offer and collecting
   acceptances, storing agreements, payment, the deposit and facts under an agreement in the network.
2. **It reaches the network through a narrow interface** (lock, deposit, fact, events): the core does not depend on the
   network's implementation; the agent and the node plug in their own.
3. **The agent** uses it as before (`agent.deals`); **the node** gets `node.client()`. The auction bidder from the core
   works on both.

## Consequences

- Any role in which an organization proposes and pays is built on the same code as a person's.
- The agent's behaviour did not change: the same code, just in a different place.
