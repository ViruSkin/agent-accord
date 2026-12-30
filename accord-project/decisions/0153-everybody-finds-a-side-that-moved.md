# 0153. Whoever acts in a deal finds a side that has moved

- Status: accepted
- Date: 2026-12-29
- Extends: [0144](0144-other-side-found-through-arbiter.md), [0148](0148-principal-is-told.md), [0150](0150-members-act-for-common-purchases.md)

## Context
An arbiter told the new address of a side only to the one its quote had been given to: the buyer who made the deal. A principal, a member of a joint purse, the seller, a courier could not ask. In
long deals — a lease, a phone contract, a salary — the agent went on using the address from the contract, and a payment for the next month failed after the other side had moved. Deals without an
arbiter had nobody to ask at all.

## Decision
1. **An arbiter answers everybody who may speak for a side of the deal.** Whoever was not given the quote shows the concluded deal with it: they are named in it, as a side or as a principal, or
   show the signature by the key of a role.
2. **After the arbiters, the indexers are asked**: `indexer.where { did }`. An indexer gives the address with every search result anyway; it answers only about participants whose records it serves.
3. **One search for everything that comes after a deal is made**: a return, a claim, the next payment, an act, a document. An agent and a node do it in the same place (`at`, `reach`), the spheres only call it. The known address is tried
   first.
4. **An address counts only if the side itself answers there** with its signed card, as before. It is remembered.
5. **A subscription follows the other side.** When it cannot be reached, its present address is looked for after the 1st, 2nd, 4th, 8th failure in a row, and not at every attempt.

## Consequences
- An arbiter sees the deal of whoever asks this way. The amounts in it stay sealed, and it is one of the arbiters the sides have chosen themselves.
- An indexer learns that somebody looks for this participant. It is asked last, and with the key of the search pass if there is one.
- A person who sells nothing and has a deal without an arbiter is still not found: their address is nobody's business.

## Rejected
- A public registry of addresses: it would show where every person's gateway is.
- The new address sent to all sides of all deals: they may be out of reach just then, and most of them will never need it.
