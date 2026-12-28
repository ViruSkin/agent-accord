# 0128. An enterprise as one party: its people buy in its name by its rules

- Status: accepted
- Date: 2026-12-28
- Extends: [0127](0127-joint-purse.md) (joint purse), [0096](0096-power-of-attorney.md) (power of attorney)

## Context
In an enterprise a buyer orders, an accountant checks, a director signs. Until now it was either one key of the enterprise for everybody or the buyer's own deals with their own money.

## Decision
1. **Two things that do not replace each other.** A power of attorney from the enterprise gives the *name*: the deal says whom it is concluded for, and the seller checks it.
   A joint purse gives the *money*: how much, and who has to agree. A purchase uses both.
2. **The enterprise is not a member of the purse**: its people vote, each with their own key. Its node puts money in and issues and revokes powers of attorney.
3. **The usual charter**: a buyer alone up to their own limit and pace; up to a larger sum — one signature of an accountant or a director; above it — two. Whoever leaves takes nothing.
4. **The account book holds the signed deal**, not only a title: every member's agent takes the seller and in whose name it was bought from the agreement itself.
   A purchase in one's own name from the enterprise's purse is therefore seen at once.
5. **Dismissal** is two network operations: the power of attorney is revoked, then the member is parted with. Neither needs the one dismissed.
6. **Of rules that need equally many other people, the one more people can vote by is used**: a request does not go to a colleague's personal limit.

## Consequences
- The core did not change except for the choice of a rule and the deal in the account book. A node can issue powers of attorney.
- Whoever changes the rules can also take the money: with one director this is one person. Two directors, or owners as those who change the rules, are better.
- Within their limit a buyer can buy the wrong thing; this is seen, not prevented.
- Deferred: several departments with budgets of their own under one budget; documents for accounting.
