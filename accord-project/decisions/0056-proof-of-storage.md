# 0056. Proof of storage: on the contract's schedule, challenge from the network beacon

- Status: accepted
- Date: 2026-12-05
- Extends: [0032](0032-storage.md)
- The beacon is now the network's random number, not the id of a block: [0121](0121-network-random-number.md)

## Context
A storage promised in its receipt to keep a file, but the only way to check was by request: the owner or an arbiter
downloads the file. Regular checks are polling, which is forbidden in this project; without them a storage could throw
the file away and answer for it only when asked.

## Decision
1. **The chunk root in the receipt.** The file is split into 4 KB chunks, and the storage signs the Merkle tree root of
   the chunks on upload. The owner no longer needs the file to verify.
2. **The deadlines are in the contract** (`checks`). They are a contract term, one-shot triggers, not the verifier's
   schedule.
3. **The challenge is the network beacon:** the id of the first block not earlier than the deadline. Nobody knows it
   before the deadline, and afterwards there is only one, so a convenient one cannot be picked. 64 chunks are derived
   from the beacon; a storage holding a share f of the file passes with probability f^64.
4. **The storage proves it itself** and delivers the proof to subscribers the moment it is made. No proof by the
   deadline is a violation; in a storage contract the proof's hash goes to the network as the `held` fact, and the block
   time is the witness.

## Consequences
- An owner who went offline learns of a violation from the missed proof; it can be verified without the file.
- A storage that manages to download the file from another one will pass. The defence is a distinct copy at each storage
  (a private file is encrypted for each with its own key). For public files the proof means "the file is available", not
  "the copy is its own".
- A storage contract with the `held` fact is not implemented in code yet: in the concept, proofs are delivered by
  subscription.

## Alternatives considered
- **Random checks by the owner on a timer.** Polling: a window between checks and a load on the owner.
- **Proof of replication with slow encoding** (as in token-based storage networks). Heavy for nodes and requires its own
  storage network (ADR 0009 — we do not use third-party networks).
