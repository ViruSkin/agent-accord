# 0169. A reserve behind promises

- Status: accepted
- Date: 2026-12-31
- Extends: [0165](0165-judged-stakes.md)

## Context
Until now whoever promised money locked all of it in the deal. An insurer of a thousand cars or a bank with a thousand deposits cannot do that: it owes to everybody, but not to all at once. People had to
trust that such an organization had not promised more than it could pay.

## Decision
1. **The stake under judges may stand behind promises.** Its terms name which share of all promises it covers at least and how often the owner states them.
2. **The owner states the sum of all promises on the network** with the root of a tree of sums. The network refuses a sum the stake cannot bear.
3. **Everybody checks their own promise.** The owner gives each holder a proof; a promise left out or made smaller is seen by its holder, and the statement signed by the owner is the evidence.
4. **First the statement, then the deal.** An insurer or a bank takes the money only after the network has accepted a statement with this promise in it.
5. **A late statement is no statement**: agents make no new deals, and the person is told.
6. **The stake does not come back while anything is promised.** Whoever has not been paid gets the money from it by the decision of the judges, as before.

## Consequences
- The network knows how much an organization owes in all, but not to whom or how much to each. A statement after every single deal shows the size of that deal: an owner with few deals should put several together.
- Honesty rests on holders who check. Agents do it by themselves, so a hidden promise is found by the very one it was given to.
- A reserve covers a part. If everybody comes at once, there may not be enough: for that there is a guarantee fund ([0171](0171-domain-savings.md)).
- The regulator and the judges are chosen by the person's agent, as with accreditors.

## Rejected
- An auditor who confirms the sum: it would have to be trusted, and it would see everybody's promises.
- Zero-knowledge proof of the sum: it hides the sum too, but the sum of what a bank or an insurer owes has to be public.
- Full cover of every promise: that is not insurance, but a deposit.

## Deferred
- Taking a part of the reserve back while there are promises; one reserve in several currencies.
