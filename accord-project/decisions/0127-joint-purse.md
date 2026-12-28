# 0127. Joint purse: several people act as one party

- Status: accepted
- Date: 2026-12-28
- Extends: [0097](0097-allowance.md) (allowance), [0110](0110-device-agents.md) (device agents)

## Context
Everything so far had one owner: a wallet, a deal, a device. But a family, flatmates, friends on a trip, a workplace or an enterprise spend together. With a power
of attorney one person gives a sum to another; that is not common money. If common money lies in the wallet of one of them, the others have only that person's word.

## Decision
1. **A joint purse is an object of the network**: one-time voting keys of its members, spending rules and a rule for changing them. The network counts the votes; no
   member, agent or application has to be trusted with that.
2. **A rule**: who, how many of them, the most for one operation, how often. "Any one up to this sum, two up to that, all of them above" is three rules.
3. **What is private stays private.** The network does not learn who the members are, what is in the purse, how much was spent or what the limit is: the limit is a hash,
   and the proof shows that the amount is within it. It sees how many keys there are, which rule was used and how often.
4. **Notes of a purse are spent only with votes.** The members share a secret that lets each of them see the money; it is not enough to take it: the ordinary
   proofs do not accept such notes, and the purse's own proofs name the purse, so the network asks for the votes.
5. **A purchase is an ordinary deal** paid from the purse. The seller needs nothing new. A refund returns to the purse, whoever of the members claims it.
6. **A question shows what is really voted for.** The voter's agent opens the hashes and checks the signed agreement: the recipients and the plan are from it, not from
   the words of the one who asks.
7. **The rules agreed to are the rules in force.** The members' agents compare the network's terms with the charter their people accepted.
8. **Common devices are device agents** whose allowance comes from the purse and returns to it.
9. **Leaving.** The member's vote stops counting in the block where the others' decision is written. In the same question they vote for the share by the rules and for
   moving the rest to a new purse with a new secret, so the one who left no longer sees it. Whoever stays can finish this if the one who led it stops halfway; a late refund
   goes on to the new purse by itself.
10. **An account book** is kept by the members' agents: who put in how much, who bought what. The network counts spendings, so an untold one is noticed.

## Consequences
- Two new circuits, two transactions, one more leaf kind of the state. Deals, sellers and arbiters did not change.
- What needs one vote, one person can spend: a limit and a pace bound it, and everybody sees it at once.
- Money already locked by a purse in a deal is not moved to another deal (a line move, a pooled deal).
- A member can always see everything in the purse; who should not see it should not be a member. A child can be a member with a rule of their own.
- If the rules ask for everyone's vote, one person can hold everything up. The charter is the place to decide this.
- A lost member is parted with by the others, if the rule for changes allows it without that member.

## Uses
The first example is a **family**: adults' daily spending without asking, larger sums together, children's pocket money, a common refrigerator. The same mechanism, with another
charter, fits flatmates, a trip, a workplace, an enterprise (a purchaser, an accountant, a director), a cooperative. No profile of a deal is needed: the family buys
in the other spheres.
