# 0117. The network: nothing on one node's word

- Status: accepted
- Date: 2026-12-28
- Extends: [0031](0031-state-merkle-root.md), [0105](0105-proof-binding-and-vote-memory.md)

## Context
The state root (ADR 0031) lets anyone check an answer without trusting the node, but it was up to the client to use it, and by
default it did not: a wrong answer of a single node could look like a payment. Inside the network, nodes have to come to the same result
from the same blocks, whatever each of them has heard elsewhere.

## Decision
1. **A participant checks what concerns its deals.** An event about our deal, a document's revocation, holder or use, a ballot and tax rates
   are taken only with a proof under the decision of the validators. A client never goes back to an earlier height.
2. **The network's name is bound to its genesis** (`name.hash`). Knowing the name is enough to check a genesis from any node and to
   start from its validators; the next ones are read from a proven state.
3. **The result of a block depends only on blocks.** Every signature inside it is checked against the key rotations in the state (ADR 0115).
4. **A block holds only admitted transactions.** Expired, repeated and over-the-limit ones are refused at the entrance and leave no trace. A
   failed one is rolled back whole.
5. **Nodes introduce themselves with a signature over a fresh challenge.** Only validators' signed messages move consensus; everyone else is a
   guest who may read.
6. **Attesting reserves is a separate role**, `reserve`. Checking people's passports does not give the right to create money.

## Limits
That an answer is the very latest cannot be proven while blocks appear only when there is work. A participant for whom it matters asks
several nodes. A client that starts from the genesis after most of the validators have changed needs a later list from someone it trusts.
