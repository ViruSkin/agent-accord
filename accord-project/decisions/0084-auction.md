# ADR 0084. Auctions: sealed bids, a participation deposit, a signed result

**Status:** accepted
**Date:** 2026-12-15
**Related:** ADR 0083 (foreclosure), ADR 0079 (earnest money), ADR 0037 (one-shot triggers)

## Context

Selling at the best price when there are several buyers: foreclosed property, a valuable item, a right to lease. Known
auction abuses: the organizer tips off "their own" bidder about other bids; discards an inconvenient bid; declares the
wrong winner; a bidder places many bids and then chooses which one to acknowledge; the winner does not complete the
purchase.

## Decision

1. **A general mechanism of the core, profile `auction/v0`.** The core does not know what is being sold: the lot is an
   organizer's string, and the sale to the winner is an ordinary deal of the sphere at the price from the result. The
   organizer is in the core, with a narrow "host" (keys, folder, its deals, facts in the network): it can be an
   organization's node or a person's agent. The bidder is in the agent.
2. **Sealed bids.** A bidder concludes a deal with the organizer and an arbiter whose terms contain only the **bid
   commitment** (lot, amount, random salt). Until closing the organizer does not see the bid and cannot leak it.
3. **The bid deposit** is locked in this deal. The plan: the deposit goes to the organizer if the bidder did not reveal
   the bid by the deadline (one cannot choose which bid to acknowledge), won and did not start the purchase by the
   deadline, or the purchase was completed (the deposit counts towards the price); it goes back if the bidder lost or
   the purchase fell through by no fault of theirs.
   A dispute goes to the arbiter, whose ruling releases both the deposit and the fee.
4. **Revealing is the bidder's fact in the network** (amount and salt), by a one-shot trigger at the moment of closing:
   no earlier and not by polling. With the fact in the network, the organizer cannot say "we did not receive it".
5. **The result is signed by the organizer** and contains all bids with a deposit: commitments and reveals. The winner
   is the highest revealed bid not below the minimum price (among equals, the smaller commitment), and the price is
   their bid. The result is in the `won` and `lost` facts. Each bidder's agent checks the signature, that every reveal
   matches its commitment, that the winner follows the rule, and that **its own bid is in the result**. A mismatch is
   evidence for the arbiter.
6. **The result comes by a one-shot trigger** when the reveal deadline has passed for all bidders; a bid after closing
   is not accepted.
7. **The sale is only to the winner and at their price**: the organizer gives the sphere's quote only to them, and the
   amount due is the price minus the deposit. The winner locked the remainder — the `bought` fact (the deposit waits for
   the outcome of the purchase, not for the deadline); the purchase was completed — `credited`, the deposit goes to the
   organizer towards the price; it fell through — `settled`, the deposit goes back. The winner's money is not frozen
   twice for the deposit amount.
8. **Applications.** Foreclosure (ADR 0083): the bank sells the pledged item at auction, with a minimum price not below
   the debt. The classifieds board (ADR 0018): a person auctions their item straight from their agent, and the winner
   buys it in an ordinary safe deal with a meeting. Home lease (ADR 0037): the right to lease for a term — the bid is
   the monthly price, and the deposit counts towards the first month. Contract works (ADR 0036): a **reverse auction** —
   the client announces a job with a price ceiling, contractors bid a price, the lowest wins; only the winner gives an
   estimate, at their bid.
9. **The organizer and the bidder are in the core**, each with a narrow "host": both a person's agent and an
   organization's node can run an auction and take part in one. To take part, a node needs a deal client (propose an
   agreement, lock the deposit); it is in the core too, shared with the agent (ADR 0086).
10. **Dispute over the result.** When a bidder's agent sees that the result does not add up, it lets the person dispute
    it before the arbiter (the "dispute" fact stops the payout of the deposit). No evidence needs to be sent: the
    organizer's mark with the signed result and the bidder's reveal are facts of the deal in the network, and the
    arbiter checks them by the same rule. If the organizer broke the rules, the deposit goes to the bidder and the
    organizer pays the arbiter. Compensation beyond the deposit (the item went to someone else) — not yet.
11. **Reserve.** The organizer MAY keep the next `reserve` bids in order as a reserve: they are marked `reserve` rather
    than `lost`, and the deposit waits. If the winner did not start the purchase by the deadline (or the purchase fell
    through), the lot is offered to the next one with a `won` fact containing the signed result and the list of those
    ahead of them; the agent checks the order. The price is their bid, and the deposit counts in the same way. Buying on
    such an offer is voluntary: each next one gets another `pay_ms`; if they did not take it by the last deadline, the
    deposit goes back. When the purchase is completed, the other reserves get `lost` at once. There is no need to run
    the auction again, and the reserve's deposit is not lost: holding it is the price of the right to buy if the winner
    backs out. The offer cannot be made outside the deal (the agent has no inbox, and a fact cannot be added to a closed
    deal), which is why a reserve keeps the deal open.
12. **Restart.** On connecting, the network returns a snapshot of open deals. After a restart the organizer re-reads it:
    deposits, reveals and disputes missed while it was down. Then it sets the one-shot triggers for the result and the
    purchase deadline again; if the deadline has already passed, the trigger fires at once. A bidder re-reads the facts
    of its deals and does not process the same mark twice. The organizer does not put in the arbiter's guarantee twice
    for the same dispute. The same holds for spheres: node behaviour that tolerates a replay (`replay`) receives, after
    each connection to the network, a snapshot of open deals as the same events that would have come by subscription.
    Deals accepted without a connection to the network receive our roles' keys on connecting. The first to have this
    enabled is the landlord: a winner's payment that came while the node was offline marks the purchase after
    connecting, and the lot is not offered to the reserve. Likewise the bank, the property seller and the works
    contractor: lines put in and facts submitted are checked against the snapshot and are not put in a second time.
    In a person's agent, the subscription to its own deals (`onDeals`) survives a reconnection and also receives a
    snapshot: a seller on the board, a tender organizer and an auction bidder finish what was missed after connecting.
    So does the registry: the roles' deposits (the lower bound of the amount proven by the network) are part of the deal
    snapshot, and in a foreclosure sale the registry counts the buyer's deposit over all deposits rather than by adding
    to an event. A party records the terms of deals accepted without a connection to the network before the snapshot: a
    deal opened in the network with a different plan or keys while the party was away is not accepted by the snapshot.
    If the terms became known after the deal had already come from the network and they do not match, the party forgets
    the deal and reports `mismatch` to subscribers.

## Consequences

- What the organizer did is visible: a discarded bid, a substituted winner and a wrong price are caught by checking the
  result.
- The protocol does not catch collusion among bidders, just as in real life.
- After the result all bidders see the others' bids (amounts without names: the result has only deal ids).

## Deferred

- Open ascending auctions; second price (Vickrey); bid increments.
- Several lots in one auction.
