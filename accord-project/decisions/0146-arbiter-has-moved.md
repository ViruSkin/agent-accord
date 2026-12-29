# 0146. An arbiter that has moved is found by its accreditor's journal

- Status: accepted
- Date: 2026-12-29
- Extends: [0122](0122-arbiter-drawn-after-dispute.md) (the arbiter by lot), [0142](0142-new-address-for-arbiters.md) (a new address)

## Context
The address of an arbiter was in two places: in the deal and in its accreditation. Both stay as they were when it moves, so a dispute or a claim had nowhere to
go, and new deals did not find the arbiter either.

## Decision
1. **The arbiter tells its accreditor** at every start, until it gets through: `accreditor.address { url }`.
2. **The accreditor writes it into its journal**, if the address is new: `accord.accreditation.arbiter.address { arbiter, url }`. The accreditation, its term and the stake do not
   change. Everybody who trusts the accreditor is subscribed to this journal and learns the address at once.
3. **The journal comes first.** Whoever turns to an arbiter takes the address from there; the one in the deal is for when the journal does not know or cannot be reached.
4. **Also after the accreditation has ended** the last address is used: the arbiter still judges the deals it was drawn for. It cannot change the address then.

## Consequences
- An arbiter is an organization, so its address is public, unlike that of a person (0142).
- The address changes at most once an hour: the journal is for ever.
- An organization's service has to give its node the trust view (`node.arbiterUrl`); without it the address in the deal is used.

## Rejected
- A new accreditation for every move: it needs a decision and a new stake, though nothing but the address has changed.
