# 0138. A claim after a deal is closed

- Status: accepted
- Date: 2026-12-29
- Extends: [0041](0041-commerce-cancel-return.md) (returns), [0122](0122-arbiter-drawn-after-dispute.md) (the arbiter by lot), [0053](0053-anonymous-review.md) (reviews)

## Context
A deal is closed, the money is with the seller, but not all promises are over: goods can be returned within so many days, there is a warranty. If the seller does not answer a request for a return or refuses at the counter, the buyer had nowhere to go: a dispute
exists only while money is locked, and the seller will not sign a new agreement with an arbiter.

## Decision
1. **A claim is a small deal of its own** (`claim/v1`) about a closed one. Its author locks the arbiter's fee, the network draws the arbiter.
2. **The other side does not sign it.** It has already agreed to these arbiters in the first deal; the lot is exactly the same, neither side can change it.
3. **The arbiter tells the other side** and waits for its answer (three days by default). It repeats until it gets through.
4. **An answer may come with a deposit** for the claimed sum and the fee. Then the ruling is paid at once, and the rest comes back.
5. **Without a deposit the ruling is not paid, but it is seen.** The closure of the claim says that this side lost and had not secured the payment. The author of the claim shows it in a review; an agent counts such claims separately from ratings.
6. **A review of a claim must prove the arbiter**: that the one who ruled is on the list the other side had signed. Otherwise anybody could stage a claim with an accomplice as the arbiter.
7. **A ruling is final**, and a claim about a claim is not possible.

## Consequences
- This belongs to the core: returns, warranties and any promise that outlives a deal, in every sphere.
- The arbiter's fee is paid by the author; the arbiter may add it to the ruled sum.
- A deal without an arbiter gives no right to a claim: the agent should tell the person before the purchase.
- If the arbiter who was drawn does not work, the fee goes back at the end of the term, and a new claim can be made. A new claim about what has been ruled on is refused by the arbiter once it is shown the earlier ruling.
- Nobody takes money from a seller by force: a seller who does not care about its reputation can keep silent. Holding back a part of the price until the term of return is over is not done.
- A sum paid by a claim does not bring back the tax (ADR 0136): there is no return deal.
