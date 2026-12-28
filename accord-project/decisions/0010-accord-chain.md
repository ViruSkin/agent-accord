# 0010. Accord network: our own implementation, node consensus by Tendermint

- Status: accepted
- Date: 2026-11-24
- Extends: [0009](0009-accord-money-issuers.md)

## Context
ADR 0009 defined the money and the design of the network: issuers' Accord currencies, nodes run by accredited
organizations, no token and no fees. We need a working network, not a single-process simulator.

## Decision
1. **A new repository, `accord-chain`** — the network node, the state, the client. `accord-ledger` remains
   a simulator until the participants and the simulated world are moved to the network.
2. **Node consensus is the Tendermint algorithm** (Buchman, Kwon, Milosevic, 2018), implemented within the
   project. Node votes are equal. A block is decided at precommit by more than 2/3 of the nodes and is final.
3. **The list of nodes** is those accredited with the `validator` role. It takes effect from the next block after
   accreditation or revocation.
4. **Blocks on demand.** A height begins when there is a transaction or an escrow deadline has come (a one-shot
   trigger). There are no scheduled empty blocks. The only timers are one-shot round timeouts.
5. **A transaction** is a signed record with a signing time. Instead of a sequence number there is a validity period
   (10 minutes) and a ban on replay. So an agent can send several transactions in parallel.
6. **Every transaction gets into a block with a result.** A failed one changes nothing except using up the limit.
7. **Transaction limit** — an allowance and a refill rate per passport; computed at the moment of the transaction from
   the block time. Accredited organizations without a passport get the organization limit.
8. **Determinism:** only blocks change the state; integers only; time is block time.
   A block carries the hash of the state after it, and every node checks it for itself.
9. **Node connections** are direct WebSocket. On start a node connects to all known nodes, and
   one that starts later connects by itself; there are no timer-based retries. A node that has fallen behind catches up
   on blocks and verifies the decisions.
10. **Participants do not query the state; they subscribe** to their account at any node.

## Consequences
- The network works with the loss of fewer than 1/3 of the nodes. Four nodes tolerate one being down.
- The closure certificate and the stake receipt are confirmed by a decided block. Their verification in the core
  (currently the ledger's signature) moves to the block decision when participants move to the network.
- **Shielded wallets** (2026-11-24): notes in a tree, nullifiers, notes encrypted for the recipient;
  proofs are Noir 1.0 and Barretenberg (UltraHonk with zero knowledge, WASM). Only
  issuance, shielding, unshielding and redemption are open. The hash is a sponge over the Poseidon2 permutation.
- **Shielded escrow** (2026-11-24) — "the one entitled collects":
  - one-time keys for the deal's roles;
  - payout lines are hashes;
  - the network evaluates conditions, and the recipient collects the line with a proof;
  - the deal's one-time keys have the deal's own allowance of transactions (32);
  - the parties' deposits (arbiter's fee, insurance) are lines that the party itself locks; out of the deposits
    of several parties, the one that loses under the ruling pays.
- **Anonymous sender** (2026-11-24) — by the RLN scheme:
  - a passport is entered in the list once (a leaf with the limit from the passport);
  - the transaction is signed by a one-time key, with a proof attached: "I am in the list, this is my k-th
    transaction this minute, k is below the limit";
  - a repeated nullifier is rejected;
  - revocation or expiry of the passport zeroes the leaf; only the root after the latest
    change is valid, and old proofs do not pass.
- Next stages:
  1. to each party its own part of the agreement (spec 04);
  2. moving the participants and the simulated world from `accord-ledger` to the network.

## Alternatives considered
- **A ready-made consensus engine** (CometBFT and similar). Rejected: the network must be our own. Only the
  algorithm is taken from other systems.
- **Proof of work or of stake.** Rejected: it needs rewards and fees, and Accord has none. A node's
  place is given by accreditation (ADR 0009, item 13).
- **Scheduled empty blocks.** Rejected: the network's work is tied to events. Deadlines use a one-shot
  trigger.
