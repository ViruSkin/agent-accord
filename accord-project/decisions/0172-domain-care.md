# 0172. A nursery and a nanny

- Status: accepted
- Date: 2026-12-31
- Extends: [0096](0096-power-of-attorney.md), [0026](0026-meeting-over-near-channel.md)

## Context
A nursery has two questions. To whom may the child be given? And what is to be paid if the child was ill for half of the month? Today the first is a paper list and a familiar face, the second a fixed sum.

## Decision
1. **The child is given by a meeting of two devices**, to the parent or to whoever holds the parent's power of attorney.
2. **A power taken back works at once.** It is checked when the person comes and again at the very hand-over.
3. **The parent sees every hand-over at that moment**, signed by the one who has come. Somebody not allowed is an alarm, not a line in a report.
4. **Only the days are paid**: the child was there, was awaited in vain, or stayed at home and this was said in time — each has its price. The most it may cost is locked beforehand.
5. **Both sides count the bill by the same facts.** The right one is accepted by the agent, a wrong one is disputed by it.
6. **The network knows nothing of the child.** The name and what must be known are sealed for the carer.

## Consequences
- A nanny at home is the same: the hand-over is when the parent leaves and comes back.
- The network cannot stop a nursery from giving the child to a stranger; it makes sure that this cannot stay unknown even for a minute.

## Rejected
- The keys of all relatives in the agreement: a change would need a new agreement, and the network would see how many people come.
- A code for whoever comes: it can be passed on or looked at.

## Deferred
- Search at an indexer, groups and free places, a replaced nanny, a deposit of the carer.
