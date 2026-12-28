# 0031. Network state root: a sparse Merkle tree

- Status: accepted
- Date: 2026-11-28
- Extends: [0010](0010-accord-chain.md)

## Context
Each block of the network records a digest of the state after it: nodes execute the block themselves and compare. Until
now it was a hash of the whole state in the form in which our implementation stores it. This brings two troubles:
another team's node that stores the data differently will not agree with the network; and one part of the state (a
balance, a document use) cannot be proved without giving away all of it.

## Decision
The digest is the root of a **sparse compressed Merkle tree**:
- the state is laid out into leaves `{ k, v }` with normative keys (the table in spec 12 §State root);
- a leaf's path is the bits of SHA-256(JCS(k)); leaves and nodes are hashed with SHA-256 under separate domains;
- an empty subtree is zeros; a subtree with a single leaf is the leaf itself.

A node serves a leaf with a proof (`/proof`) together with the block and the decision on it. The client checks the
quorum of known validators and the proof — without trusting the node.

## Consequences
- The root is the same in any implementation that knows the table of leaves.
- A person's phone verifies its balance, a document use or a deal's outcome by a single proof.
- A new state field without a rule in the table is an error in the code, not a silent omission.
- Old blocks (with the previous state hash) fail verification: local networks and demo data are created anew.

## Rejected
- A hash of the whole state — tied to the implementation, proves nothing in parts.
- A tree over a sorted list of leaves — an insertion shifts all paths, and a proof of absence is harder.
- Poseidon2 instead of SHA-256 for the state tree — needed only inside zero-knowledge proofs; here
  simplicity and verification on any device matter more.

## Addendum (2026-12-04): a stored tree
- A node stores the tree's nodes. Executing a block marks which leaves it wrote to (writes are tracked at any depth of
  the state); after the block only they and the path from them to the root are recomputed. The root is the same as by
  the definition.
- Tree nodes are immutable: a new state shares untouched subtrees with its parent, and a draft block does not harm the
  parent.
- A safeguard: with `ACCORD_ROOT_CHECK=1` every root is compared with a full recomputation — this is how the tests are
  run.
- A measurement on ~100 thousand leaves: a full recomputation takes ~1.5 s, a block now takes ~0.13 s, of which ~0.1 s
  is a full copy of the state before executing the block. The next step for a large network is a state without a full
  copy (copy-on-write or rollback by a write log); this is an implementation matter, and the protocol does not change.
