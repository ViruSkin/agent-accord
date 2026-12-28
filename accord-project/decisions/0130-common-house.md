# 0130. A common house: an assembly that decides by shares, and a right to pay once

- Status: accepted
- Date: 2026-12-28
- Extended by: [0131](0131-purse-moves-by-assembly.md) (the money moves when a member goes)
- Extends: [0127](0127-joint-purse.md) (joint purse), [0036](0036-domain-works.md) (works by stages)

## Context
Owners of a building, members of a cooperative or a garden community pay together for large things: a roof, an elevator, a road. There are many of them, their shares differ,
and the money is managed by a few. The usual trouble is that the decision and the money live apart: the vote is on paper, and the account belongs to the board. The joint
purse had at most 32 members and rules changed by named people with one vote each.

## Decision
1. **The assembly.** The terms of a purse may be changed not by named people but by all its members with weights (`change { weights, bp }`): a motion is adopted when more than
   `bp` / 10 000 of all the weight is for it. A purse has up to 256 members.
2. **A decision is money, not paper.** A motion carries the new rules themselves. The network counts the votes and puts them in force in the block of the deciding vote. The board
   does not carry the decision out and cannot refuse, delay or alter it. A motion may also be only words: then the hash of the text stands on the network with the result.
3. **All the weight counts, not those who came.** Silence is not consent, so there is no quorum to play with. A motion ends as soon as the remaining votes cannot change it, or at the deadline.
4. **A right to pay once.** For a large work the assembly adds a rule: not more than this sum, once, only in a deal with this contractor (`only`). A rule that a change leaves as it
   was remembers its uses, so a right once used does not come back with the next motion.
5. **Several owners' agents confirm the payment.** The network does not see who the contractor is; the agents do, from the agreement signed by both sides. The agent of an owner who was
   for the motion compares the agreement with it and votes by itself; any other owner is asked. So nobody who merely starts the payment can send the money elsewhere.
6. **Votes in a purse are open to its members.** Owners see who was for what, as in a real assembly; the network sees one-time keys and weights. For a secret question there is the
   secret ballot (ADR 0100).
7. **Works are paid from a purse** in the same way as purchases: stages, the arbiter and the warranty are those of ADR 0036, a refund returns to the purse.

## Consequences
- An example, `examples/house`: the charter by shares, small expenses of the board, a work proposed to the owners, a flat sold, dues and who owes them.
- When a flat is sold the new owner agrees first, then the assembly replaces the member; the weight passes on. The former owner no longer votes or spends, and the money
  moves to a purse they cannot see (ADR 0131).
- A payment that came back (the contractor did not begin) has used the right: a new motion is needed.
- A member of an assembly cannot leave with a share or be parted with by the votes of a few: this too is a motion.
- Deferred: an elected board that changes by itself at the end of its term, voting by power of attorney, different majorities for different questions.
