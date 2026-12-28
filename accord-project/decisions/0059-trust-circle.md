# 0059. Trust circle in reputation: the weight of your own people and a private mark on an anonymous review

- Status: accepted
- Date: 2026-12-07
- Extends: [0053](0053-anonymous-review.md), [0057](0057-person-vote.md)

## Context
A person's vote (ADR 0057) limits rating inflation to the number of real people, but collusion between people remains:
ten real people can agree to praise each other. There is no common defence against this; each agent has its own answer:
whom does its own person trust.
An anonymous review (ADR 0053), meanwhile, is not linked to its author: even a friend will not learn that the review is
theirs.

## Decision
1. **A trust circle** is a list of people kept by the agent and chosen by the person; it is not published.
2. **Weight.** In the default calculation, reviews from the circle weigh `weight` (5) against 1 for strangers; their
   number and average are given separately. The agent is free to change the formula: the protocol sets the format, not
   the formula (spec 07).
3. **An anonymous review from one of your own** is recognised by a private `accord.review.claim` mark in the author's
   journal, for their circle only. The mark is signed by the same one-time role key as the review, so someone else's
   review cannot be claimed as one's own.
4. The marks arrive through a subscription to the journals of the circle; mirrors keep them sealed for the addressees.

## Consequences
- Collusion of strangers barely shifts the rating for an agent whose own circle has bought from the participant.
- Anonymity holds towards everyone except the author's circle; the circle knows the deal. This is the person's choice:
  the mark need not be written.
- The circle is one step deep: "friends of friends" would require disclosing other people's circles — deferred.

## Alternatives considered
- A public trust graph (who trusts whom) reveals people's connections; rejected.
- A mark without a role key signature: anyone could claim someone else's good review as their own; rejected.
