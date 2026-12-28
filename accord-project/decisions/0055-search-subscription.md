# 0055. Search subscription: a pass for a one-time key

- Status: accepted
- Date: 2026-12-05
- Extends: [0011](0011-own-node-list.md)

## Context
ADR 0011 set the direction — the indexer is paid by people's agents, not by shops — but there was no mechanism: search
was free for everyone, and an indexer had no income except selling places in the results, which the protocol forbids.

## Decision
1. **Prices are public:** an `accord.pricing` record in the indexer's journal (period, price, number of searches, free
   hourly quota).
2. **A paid period is a pass**, signed by the indexer, for the agent's **one-time key**. Searches are signed with this
   key, not with the person's did.
3. **The indexer admits to search** on a valid pass or the free quota; otherwise `payment_required`.
4. **Results do not depend on payment**; registration and places in the results are not for sale — the query sets the
   order.
5. **Payment is not a protocol norm.** The example is the `search-pass/v0` profile: network escrow, a payout on the
   "pass issued" fact; if it was not issued, the money comes back by itself.

## Consequences
- The indexer's interest matches the interest of the one searching: bad search loses subscribers.
- The indexer knows the payer and can link the period's searches to them. Unlinkable payment means a blind signature on
  the pass; there are no post-quantum blind signatures of acceptable size yet — deferred.
- The free quota is counted per sender and can be bypassed with new keys: it is a gift from the indexer, not a defence.
- An agent without a pass searches with its did, as before; free indexers change nothing.

## Alternatives considered
- **Paying for every search with a transfer.** A network transaction for every query is slow and reveals search frequency.
- **Shops paying for placement.** A conflict of interest: the results start serving whoever pays.
- **A commission on the deal.** The indexer does not take part in the deal (ADR 0011).
