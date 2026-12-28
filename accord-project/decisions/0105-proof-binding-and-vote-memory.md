# 0105. Binding the proof to the transaction, and validator memory

- Status: accepted
- Date: 2026-12-28
- Extends: [0009](0009-accord-money-issuers.md) items 18, 21; [0010](0010-accord-chain.md)

## Context
While preparing the package for the security review, two holes were found, both confirmed by experiment.
1. **Substituting encrypted notes.** The proof of a shielded transaction was not bound to `notes` and to the line
   openings. Someone who saw the transaction before the block could send the same proof in their own name with corrupted
   notes: the inputs are spent, and nobody can open the new notes. Money cannot be stolen this way, but it can be
   destroyed.
2. **Voting after a restart.** A validator remembered its votes only in memory. Having crashed in the middle of a
   height, it voted at the same step again: it lost its stake for equivocation, and in a mass failure the network could
   take two decisions.

## Decision
- **A public input `binding` in all shielded transaction circuits** — a hash of the network, the sender, the kind and the
  whole body of the transaction except the proofs themselves. A node computes it itself; the transaction has no such field,
  so there is nothing to forge. The previous bindings to the withdrawal recipient and to the redemption are not needed:
  those fields are in the body.
- **A validator writes to disk** each of its votes, proposals and locks — before sending, waiting for the write. After a
  restart it continues from the same round and repeats what was written. If a vote is recorded at a height ahead (the
  blocks on disk lag behind), it stays silent until that height.

## Consequences
- The order of building a transaction: first the notes, the openings and the audit copy, then the proof.
- A finished proof cannot be signed with another key: the key is chosen before the proof.
- Six circuits were rebuilt; the network's test vectors were rebuilt.
- Every vote is a write to disk. This is the price of security (size and speed give way to it).

## Alternatives considered
- **Hash only `notes`.** Rejected: the line openings, the audit copy and the sender would remain.
- **Move note encryption inside the circuit.** Rejected: ML-KEM in a circuit is too expensive, and the binding is
  enough.
- **Skip a height after a restart.** Rejected: if all nodes restarted at the same time, the network would halt.
