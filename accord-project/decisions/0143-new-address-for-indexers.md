# 0143. A person's gateway tells the indexers its address at every start

- Status: accepted
- Date: 2026-12-29
- Extends: [0018](0018-board-classifieds.md) (people publish through their gateways), [0142](0142-new-address-for-arbiters.md) (a new address)

## Context
An organization's node introduces itself to its indexers at every start, and they learn its address. A person's gateway did so only when it published
something. After a move the person's listing stayed in search with the old address, and buyers could not reach the seller. A node whose indexer was out of
reach at the start did not try again either.

## Decision
1. **The gateway does the same as the node.** It remembers the indexers that hold the person's records and registers with them again at every start.
2. **The same claims.** The passport is shown with the claims disclosed to that indexer before, nothing more.
3. **Until it gets through.** One out of reach is tried again after a growing pause, both by the gateway and by the node. An explicit refusal ends the attempts.
4. **Only indexers that hold the person's records.** Those the person merely searches at are not told.

## Consequences
- Whoever finds a record gets the address that works now.
- A buyer who found the listing before the move has to search again.
- An indexer that has itself moved is not found this way.

## Rejected
- Telling only when the address has changed: the indexer also resubscribes to the journal at a registration, so it is useful at every start.
