# 0167. Purchases between enterprises and public procurement

- Status: accepted
- Date: 2026-12-30
- Extends: [0084](0084-auction.md) (auctions), [0128](0128-enterprise-as-one-party.md) (enterprise), [0036](0036-domain-works.md) (tender for works)

## Context
A factory needs packaging, a hotel needs linen, a town needs road salt. The buyer announces what is needed, suppliers compete, the winner delivers in batches for months.
The core could only choose one winner by the lowest price, and a supplier had to learn of a tender from somewhere.
What goes wrong in life: requirements that appear after the bids; points given by taste; an inconvenient bidder turned away; a low price and then late or different goods;
a buyer that does not take what it ordered.

## Decision
1. **One sphere, profile `supply/v0`**, for enterprises and for agencies. Public procurement is the same with everything open.
2. **The terms are known before the bids and do not change.** The whole lot is in the published record; the bid, the contract and the batches refer to its digest.
   Suppliers subscribe to a board and hear of a tender at the moment it is published.
3. **Points are a formula of the core auction** (`score`): weights and limits are announced, every bidder counts the same number. The points of a bid do not depend on other bids,
   so a dummy bid shifts nothing. What was promised for points (for example, how soon) becomes a term of the contract.
4. **Several winners** (`winners`): the quantity is divided by places in shares announced in advance. The reserve takes the place of whoever fell out.
5. **Requirements are claims of a passport.** A bidder shows only those asked for, to the buyer only, before the price is opened.
6. **In public procurement a refusal is in the signed result, with the reason** (`open`). The deposit of a refused bid waits, and so does the contract: a refusal can be disputed
   before the arbiter. If it was wrong, the tender is void. The award with all bids and names is published, and anybody can recount it.
7. **The contract holds guarantees of both sides**, not the price of a year. Whoever withdraws loses theirs to the other. A sample, if one is needed, is approved before the first batch;
   each batch names it.
8. **Each batch is its own deal**: its price is locked when it is ordered. It is delivered by a meeting, so the time cannot be argued about. For lateness a part of the price announced in advance goes
   back to the buyer at that very moment; a batch that does not come goes back in full.
9. **A winner is protected from silence.** If the buyer does not conclude the contract, the supplier's node disputes before the bid deposit would be lost.
10. **An enterprise buys through its people** (ADR 0128): the tender is in its name by a power of attorney, the money may be a joint purse.

11. **Delivery is an option.** A tender may be for a service (a website, a translation, an audit): then `delivery` is absent, the result is handed in as an act with files, and the buyer checks it.
    For goods the tender says who brings them (`delivery`): the supplier or the buyer. That side decides by itself: its own transport, or a delivery service found like any other. There is no delivery of its own in this
    sphere: a batch goes as an ordinary parcel (`parcel/v0`, ADR 0113), where the carrier answers for the goods with its deposit.
    - The supplier brings: the buyer signs for the parcel, and its agent at once signs for the batch.
    - The buyer collects: the goods are delivered when the buyer or its delivery service has taken them from the supplier. The supplier says `ready`, and after that it is not late.
    - If the parcel was handed over and the buyer does not sign for the batch, the supplier's node disputes by itself.
12. **A parcel may be paid by the recipient** (`paid_by`), who then has it collected: the same way, the same hands, only the payer and the owner of the declared value change. It is for every parcel, not only for this sphere.

## Consequences
- The auction of the core has points, several winners and refusals for every sphere, not only for this one.
- Whether the goods are like the sample is judged by people, and in a dispute by the arbiter.
- That a public tender is not concluded while a refusal is disputed is kept by the buyer's agent and seen by everybody; the network does not enforce it.
- Collusion of bidders is not caught, as in ADR 0084; bids of one owner — [0168](0168-tender-rules.md).

## Rejected
- Points relative to the best bid ("the lowest price gets everything, the others in proportion"): a dummy bid changes who wins.
- The price of the whole contract locked at once: nobody has a year of purchases lying idle.
- A separate sphere for public procurement: the same deals with more openness.

## Deferred
- Requirements met by separate documents (a certificate for one kind of goods), not by a claim of the passport.
- One batch in several parcels.
- Tools of the gateway for this sphere.
