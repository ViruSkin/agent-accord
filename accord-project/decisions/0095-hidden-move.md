# 0095. Hidden line move

- Status: accepted
- Date: 2026-12-16

## Context

A line move (ADR 0094) shows the network from which deal to which the money went. In a pooled deal this means that the
list of deals that paid into it can be collected from it and linked together.

## Decision

1. A payout declares the move hidden: `move.hidden: { within }`.
2. The fact names the destination only by the hash `commit = H(deal, terms, salt)`. On accepting the fact, the network
   at once takes the payout's lines out of the deal: each becomes a leaf of the common note tree,
   `H(line, commit, deadline)`.
3. The payer spends the leaf with a new transaction `shield.move.out` (the `moveout` circuit): they prove that the leaf is
   theirs and is in the tree, naming neither the leaf nor the source deal; the nullifier `H(sk, line)` prevents spending
   twice.
4. Before the deadline, only into the destination deal named by the hash; after the deadline, back to oneself as a note.
   The money is not lost if the payer did not make the move.

## Consequences

- The link between the source deal and the destination is not visible to the network: the leaf hides among all the notes
  of the tree.
- The visible move (ADR 0094) remains: where it matters that the line stays in the source deal until the move (a penalty
  for non-performance), the hidden one does not fit, as the lines leave the deal right on the fact.
- The deal, the terms and the salt are passed to the payer by a party outside the network (or encrypted in the fact's
  data).
- The network still sees the destination deal, the time of the move and the roles of its keys.
