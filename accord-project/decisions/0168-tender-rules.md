# 0168. Rules of tenders

- Status: accepted
- Date: 2026-12-30
- Extends: [0167](0167-domain-supply.md) (purchases), [0084](0084-auction.md) (auctions), [0128](0128-enterprise-as-one-party.md) (enterprise)

## Context
A tender with a price and requirements leaves gaps known from life. A large purchase is split into small ones to avoid a tender. One person bids through several enterprises, and those who run them may not even know that they
have a common owner. A winner undercuts everybody and then does not deliver. A design cannot be compared by a number. Prices of materials change during a contract of a year. Several enterprises, often of one owner, want to buy together.

## Decision
Every rule is announced in the lot before the bids, and is checked by agents from signatures and facts, not from declarations.

1. **Large money goes only to the winner of a tender.** The purse of an enterprise has a threshold for a period: everything bought without a tender counts towards it together, and the network does the counting, so splitting gives nothing.
   Above it only one vote decides — that of a control agent. It has seen the tender on the board when it was announced, checks how long it was open, the signed result, the winner and the sum, and refuses anything else.
2. **One owner — one competitor.** Nobody is asked who owns them, and nobody is punished. The registry that issues the passport knows the owners, also through other organizations, and puts a hidden mark of each into the passport: the same
   person gives the same mark everywhere, and nobody can tell from it who it is. The buyer's agent sees equal marks; of these bids only the best takes part, the others get their deposits back and are told why. In public procurement
   a bidder with the same owner as the buyer does not take part. The same rule leaves a group free to buy and sell inside itself when the purchase is private.
3. **Questions.** Anybody asks before the bids close, the answer is published to all at once and does not say who has asked. An answer does not change the terms.
4. **A suspiciously low price** is not refused: it needs a larger guarantee, both numbers announced in advance. It is compared with the middle one of the others, and only when there are at least two of them.
5. **Experience by facts**: so many deals closed without a refund and without a lost dispute. The proof is the network's certificate of closing and the bidder's own link to the key of its role; the other sides are not named.
6. **Several items or stages** in one tender, each with its own price: the bid names all of them, its amount is their sum by the quantities.
7. **A commission** judges what has no number. After the bids close it gets the proposals without names and prices; each judge signs values over the commitment of a bid. All of it is in the network before anybody reveals a price.
   Only judges who have judged every bid count, and the average is recounted by everybody.
8. **A contract changes only as was announced**: more at the same price up to a limit; the price of a batch by a public index within a cap. The index is a common fact posted in the network by its issuer.
9. **Subcontractors** only if the tender allows them. Each agrees by its own signature, shows the buyer the same requirements, and the buyer's agent confirms. The supplier answers for them; an act names who has done the work.
10. **A joint purchase**: several buyers sign the same lot with their shares. The first runs the tender; each has its own contract, money and batches at the price that has won, and checks the signed result itself.

## Consequences
- Groups, prices by parts and judges are in the core auction and are open to every sphere.
- Common ownership is as complete as the registry's book. A registry that keeps no such book cannot serve tenders with rule 2: the passport must show the marks, even an empty list.
- Agreement between independent bidders is still not caught.
- A supplier shows the deals it wants to show: experience says what was done, not what went wrong elsewhere.

## Rejected
- A declaration of related parties with a penalty: an honest manager may not know the owner, a dishonest one will not tell.
- Refusing low prices: a real saving would be lost.
- Judges after the reveal: the price would sway the points.

## Deferred
- Separate documents as requirements.
- Tools of the gateway for this sphere.
