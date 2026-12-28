# 0034. Validator equivocation: proof from anyone, forfeiture of the stake

- Status: accepted
- Date: 2026-12-04
- Extends: [0010](0010-accord-chain.md)

## Context
A block in the network is final at the moment of decision: more than 2/3 of the validators have signed a precommit.
History can be rewritten only if some of the validators sign two different blocks at one height. Until now such a
validator risked nothing: nodes simply counted its first vote.

## Decision
- Two signed votes of one validator for one step (network, height, round, kind) for different blocks are
  **proof of equivocation**. It is verified from the signatures themselves, without trusting whoever sent it.
- Anyone can send it with the transaction `validator.equivocation`. In the same block the network removes the validator's
  role and seizes all its validator stakes in favor of the beneficiaries; the proof remains in the state.
- A validator's stake is `stake.lock` with the purpose `validator`, only in favor of the network's accreditor.
- A node that has itself received a second vote sends the proof at once, on the event.

## Consequences
- An attempt to rewrite history costs a validator its role and its stake; a single signature in the pair is enough.
- The size of the stake is a rule of the network's accreditor, not of the protocol: the state decides for itself how
  much to require.
- Nodes do not store votes of past heights: proof about them will come only if someone else has kept the pair.

## Rejected
- A reward to the informer from what is seized — not for now: nodes send the proof themselves anyway; a reward would add
  a dispute over who was first.
- Punishment for missed votes (unavailability) — it is not malice; the accreditor removes such a validator itself.
- Automatic forfeiture without a transaction — nodes would see different pairs at different times, while the outcome must
  be in a block.
