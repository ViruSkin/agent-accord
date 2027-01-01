# 0177. The council of accreditors

- Status: accepted
- Date: 2027-01-01

## Context
The accreditors were written into the genesis for good, and each of them alone gave and took away any role: validators, issuers, verifiers. A stolen working key could be rotated out by its owner, but there was no remedy for a
lost one or for an accreditor that turned against the network, and until the rotation one key was enough to take the nodes and the banks away. An outside reader asked what happens then; the answer was "nothing can be done".

## Decision
1. **Decisions need `k` votes** of the accreditors: more than a half, and with three or more at least one fewer than all. One stolen key decides nothing, one lost key stops nothing.
2. **Removal needs the same votes as admission.** One vote that removes would let one stolen key stop every bank and every node. Speed is not lost: a revocation in the journal of an accreditor works at once for everyone who
   trusts it.
3. **The council changes itself**, with the same votes and after a wait (7 days by default). Everyone sees the change before it is in force.
4. **A vote can be taken back.** This is what the wait is for: the owner rotates the stolen key and withdraws what was decided with it.
5. A network with one accreditor works as before; the default rules follow from the number of accreditors.

## Consequences
- The form of the genesis and the state changes; the test vectors are regenerated.
- The validators' stakes are in favor of a particular accreditor. When it leaves the council, the council SHOULD ask for new stakes.
- If more keys are lost than the council can do without, or `k` accreditors act together against the others, the network has no answer inside itself. That is the trust it is built on, and the WhitePaper says so.
- The audit bodies are still fixed by the genesis.

## Rejected
- **A threshold signature of one common key**: the network would not see who decided, and the post-quantum signatures we use have no ready threshold scheme.
- **Votes of validators or of people over the accreditors**: validators are appointed by the accreditors, and the roll of people consists of passports from verifiers they have accredited; such a vote would depend on those it is meant to limit.
- **A wait for every decision**: a compromised bank would keep issuing for a week.
