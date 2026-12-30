# 0166. A vote given to somebody else, votes by securities

- Status: accepted
- Date: 2026-12-30
- Extends: [0100](0100-secret-ballot.md), [0163](0163-one-person-one-entry.md), [0091](0091-securities.md)

## Context
Only the person themselves could vote, and every vote weighed the same. Owners of a company vote by their shares, and somebody who cannot take part asks another one to vote.

## Decision
1. **A person gives their vote in one ballot to somebody's one-time key.** The proof of the right to vote is attached to the key instead of the choice. The receiver chooses.
2. **The owner's own vote always wins**: cast before the deadline, it takes the place of the one cast for them.
3. **A ballot may be of securities**: one unit — one vote.
4. **To vote, securities are locked until the end of the ballot** in a deal of the holder with themselves, and come back without anybody's consent. A unit that stands still cannot be sold and vote again.
5. **The network learns how many units voted for what, and not whose they are.** The deal is made by a one-time key, the number of units is opened with the vote.
6. The votes of securities can be given to somebody else in the same way.
7. All of it works with hidden votes too: whoever has cast a vote reveals it.

## Consequences
- The network sees that a vote was cast for somebody, but not for whom and by whom.
- The receiver may vote otherwise than asked. The owner sees it in an open ballot only by the totals, and can vote themselves.
- A very large holder can be guessed by the number. They may vote in several parts.
- Securities cannot be sold while they vote.
- A vote is given for one ballot that is already open, not in advance for all of them.

## Rejected
- A list of holders at a date: the network does not know who holds what, and must not.
- A power of attorney shown to the network: it would name both.
