# 0142. A new address is told to the arbiters of one's deals

- Status: accepted
- Date: 2026-12-29
- Extends: [0138](0138-claim-after-closing.md), [0140](0140-claims-noticed-by-organization.md), [0141](0141-claims-against-a-person.md) (claims)

## Context
A claim can come long after a deal. The arbiter tells the other side at the address it had when the deal was made. If a person or an organization has moved since, the claim does not arrive, and they lose without knowing.

## Decision
1. **Whoever moves tells.** At a start with a new address the node or the gateway sends it, signed, to the arbiters of its own deals, until it gets through. They are named in every deal with a lot, so no search is needed.
2. **Only to them.** The address is not published: people should not have a public record of where they are.
3. **Under a quote.** The message names the arbiter's quotes from the deals. The arbiter keeps an address only under a quote it has given, only for the sender, a few per quote: nobody can move somebody else, and strangers cannot fill the arbiter's disk.
4. **An undelivered claim goes at once** to the new address; the arbiter does not wait for its next attempt.

## Consequences
- The arbiter learns that the sender takes part in a deal with this quote. It learns neither what the deal is nor its other sides.
- The time for the answer runs from when the claim was made, not from when it was delivered (changed by [0145](0145-answer-time-from-delivery.md)).
- An arbiter that has itself moved is not found this way (solved by [0146](0146-arbiter-has-moved.md)).

## Rejected
- Addresses on the network: they would stay there forever and be seen by everybody.
- A public record in the journal: the journal is at the address that is gone, and not everybody has a mirror.
