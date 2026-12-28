# 0121. The network's random number is made from secrets committed in advance

- Status: accepted
- Date: 2026-12-28
- Extends: [0056](0056-proof-of-storage.md)

## Context
Checks at a due time and draws by lot need a number that nobody knows beforehand and nobody can choose. The id of a block served as such a number. An id
depends on everything in the block, and the contents of a block are put together by one validator.

## Decision
1. Every block carries a random number. It is mixed from the previous number, the height and a secret opened by the block's proposer. The transactions
   and the time of the block do not affect it.
2. A validator commits to a secret in advance: each block it proposes opens the secret it committed to in its previous one and commits to the next. A
   block that opens anything else is not valid.
3. The secrets are derived from the validator's keys, so there is nothing to store, and a restarted validator opens the right one.
4. The beacon of a time is the random number of the first block not earlier than that time.

## Alternatives
- **A threshold signature of the validators** gives a number nobody can hold back. Such schemes in wide use are not post-quantum, and a change of the
  validator list requires a new joint key. We return to it when a suitable post-quantum scheme exists.
- **Verifiable delay functions** need special assumptions about hardware speed.

## Consequences
- A proposer has one choice left: to stay silent and lose its turn. The next validator then opens its own secret, which the silent one does not know. A
  lost turn is seen by everybody.
- The first block of each validator opens nothing, since there was no commitment yet: right after the network starts, or after a validator is added, the
  number rests on the earlier ones.
- The format of a block changes.
