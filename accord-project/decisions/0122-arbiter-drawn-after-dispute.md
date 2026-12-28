# 0122. The network draws the arbiter, and only when there is a dispute

- Status: accepted
- Date: 2026-12-28
- Extends: [0121](0121-network-random-number.md), [0024](0024-arbiter-fee-brackets.md)

## Context
The arbiter was named in the offer: drawn by lot from the common ones by a hash of data of the deal. Two things are wrong with that. The data of a deal is
made by its parties, so the draw rests on what they choose. And an arbiter signs every agreement, although almost none of them comes to a dispute.

## Decision
1. An agreement names no arbiter. It holds the **lot**: the signed quotes of all the arbiters common to the parties, and in the payment plan `draw` — the
   deal keys of those whose fee is within every party's cap. Every party checks the lot itself.
2. When the dispute fact reaches the network, the arbiter is drawn in the next block, by the random number of that block (ADR 0121). The money is locked by
   then, so the parties cannot start over for the sake of another arbiter.
3. Until the draw nobody holds the role. Its place in the plan is the **seat**: a key and a payout address that all parties derive from the arbiters'
   quotes. The seat signs nothing. The network accepts facts and the claim of the fee only from the drawn key.
4. An arbiter's quote is its promise to judge. It signs no agreements and learns of a deal when a party sends it the case together with the agreement.
5. The deposit in a dispute is the highest fee in the lot: the lines of a shielded escrow are fixed before the draw.
6. A change order and a continuation of a deal take their lot from the arbiters of the main deal.

## Alternatives
- **Draw when the agreement is made, by the network's number.** The parties see the result before any money is locked and can drop the deal.
- **Draw in the same block as the dispute.** The proposer of a block knows its number before it decides which transactions to put in.
- **A panel of several arbiters.** Three fees instead of one. It can be added later on top of the same draw.

## Consequences
- The roles of an agreement do not include `arbiter`; the closure certificate names the key of the drawn one, and if there was no dispute — nobody.
- An arbiter does not see deals without a dispute. Neither do outsiders learn who could have judged.
- A single common arbiter is a lot of one: the draw changes nothing, and the parties see this beforehand.
- An insurer agrees to a deal only if every arbiter in the lot is on its list.
- The loser may pay a little more than the drawn arbiter's own tariff: the highest fee in the lot. The caps of the parties still hold.
