# 0162. A ballot for a circle

- Status: accepted
- Date: 2026-12-29
- Extends: [0100](0100-secret-ballot.md)

## Context
Every passport of the network could vote. The residents of a district or the members of a club could not decide among themselves.

## Decision
1. **The organizer collects cards**: a passport with only the claims it asks for. It checks them by its own trust and rule.
2. **It opens the ballot with a list of entries** of these passports in the network's anonymous list. The network checks that each entry is there: no votes without a passport can be added.
3. **The network makes a tree of this list, and a voter proves being in it** by the same circuit as before. Who has voted and how is not visible.
4. **From 3 to 5000 voters.** The list does not change after the opening.

## Consequences
- Who may vote is visible, and anyone left out sees it at once. Who has voted is not.
- In a small circle a unanimous result shows how everybody voted; no protocol can prevent that.
- Whose passport ends after the opening keeps the vote: the network cannot tell which one it is.

## Rejected
- Proving the claim itself inside the vote (a district in the passport): every kind of claim would need its own circuit.
- A list held by the organizer alone: nobody could check that it has not added voters of its own.
