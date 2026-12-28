# 0060. Person tag: our own circuit without a number

- Status: accepted
- Date: 2026-12-07
- Refines: [0057](0057-person-vote.md)

## Context
A person's vote (ADR 0057) took its tag from the anonymous rate limit circuit: `nf = H(secret, epoch, k)`, `k < quota`.
The number `k` is hidden in the proof, so by varying `k` a person got up to the passport quota (10 by default) of
different tags for one participant — ten votes instead of one.

## Decision
1. A separate `person` circuit over the same network list: `nf = H([secret, scope], PERSON)`. There is no number, and a
   second tag in the same scope cannot be obtained.
2. Its own purpose label (10): a person tag will not coincide with the tags of anonymous rate limit transactions.
3. A review carries a tag only from `person`; the field `inputs.epoch` became `inputs.scope`. The earlier `ratelimit`
   tags are not accepted (the stage is a concept, we do not keep compatibility).

## Consequences
- One passport is exactly one vote on a participant; collusion comes down to the number of real people, and beyond that
  there is the trust circle (ADR 0059).
- The circuit is general: other "one person, one action" areas (voting, one-time handouts) MAY use it with their own
  scope.
- One more circuit to build and verify; the proof is the same size as for the anonymous rate limit.

## Alternatives considered
- Opening `k` in the rate limit circuit and requiring `k = 0` changes the transactions circuit and reveals the number of
  transactions per minute; rejected.
