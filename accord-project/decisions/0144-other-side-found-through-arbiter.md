# 0144. The other side of a deal that has moved is found through the arbiter of the deal

- Status: accepted
- Date: 2026-12-29
- Extends: [0041](0041-commerce-cancel-return.md) (returns), [0142](0142-new-address-for-arbiters.md) (a new address)

## Context
After a deal the buyer remembers where the seller was. If the seller has moved, a return goes to an address where nobody answers. The seller cannot tell the
buyer: it has never known where the buyer is, and it should not.

## Decision
1. **The buyer asks when it needs to.** First the known address is checked: does the seller itself answer there, with its signed card? Only if not, the
   arbiters of the deal are asked. Whoever moves has already told them (ADR 0142).
2. **The arbiter answers only the one its quote was given to.** That is a side of the same deal which knew the old address anyway.
3. **An address counts only if the other side itself answers at it.** Then it is remembered. A wrong answer of an arbiter leads nowhere.

## Consequences
- The buyer's address stays unknown to the seller.
- A deal without an arbiter has nobody to ask: the buyer finds the seller through search. *(Since [0153](0153-everybody-finds-a-side-that-moved.md) the agent asks its indexers itself.)*
- If the seller has moved and the arbiter does not know yet, the return fails as before and can be repeated later.

## Rejected
- The seller tells its buyers: it would have to keep their addresses.
