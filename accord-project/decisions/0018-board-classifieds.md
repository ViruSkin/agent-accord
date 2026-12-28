# 0018. Classifieds board: a person as the provider, common protection against junk and forgery

- Status: accepted as a direction
- Date: 2026-11-26
- Extends: [0005](0005-indexer-schemas.md), [0012](0012-domain-taxi.md), [0016](0016-transferable-documents-tickets.md)

## Context
In all previous spheres the provider is an organization with its own node. On a classifieds board both sides are
ordinary people. This tests the core on two things:
- whether a person without their own node can be a full provider: quote, agreement, meeting;
- whether the core has a **common** mechanism against junk and forgery.

Forgery varies: other people's things presented as one's own, mass fake lots, an intermediary posing as the provider,
one and the same thing from many accounts. There will always be special cases; we need common mechanisms, not a rule for
each case.

Listings do not go into the network (blockchain). The network would grow without limit, while listings live for weeks
and are taken down, and nothing can be deleted from the network.

## Decision
1. **Core (layer 1):**
   - **Any participant can be a provider.** Quotes and acceptances of offers (spec 04) are a common core mechanism
     (`ProviderDeals`), used by both an organization's node and a person's agent. The person's gateway serves their
     journal and answers quote requests at its address — the person does not need a node of their own.
   - **Indexer rules.** On top of the schema an indexer MAY reject a record (the reason is in the receipt) and not show
     an accepted one until a condition is met (spec 03). The author waits for the receipt for that very record.
   - **Anchors per sphere.** The identity registry puts into a person's passport an anchor for each sphere (`anchor` —
     events, `anchor_board` — listings). One document means one anchor in a sphere, however many accounts there are.
     Anchors of different spheres cannot be linked to one another.
2. **Five common protection mechanisms** (layer 2: the board assembles them, the core provides the bricks):
   - **One person — one anchor.** Limits (how many active listings, how many new ones per hour) go by anchor, not by
     account. Reputation accumulates on the anchor.
   - **A deposit instead of a fee.** A small amount is locked for a listing — a private "author ↔ board" deal. When the
     listing is taken down or its term ends, the deposit returns by itself: an honest author pays nothing, mass forgery
     costs money. The board cannot take the deposit by itself; it can be taken by an arbiter's ruling (complaints are
     the next step).
   - **It is visible who is selling.** The passport shows whether the author is a person or an organization. It is the
     listing's author who signs the deal and shows the code at the meeting — a substitution is visible at the meeting.
   - **Proof of ownership** (if the board wants it): a holder document or a closure certificate for the deal in which
     the thing was bought.
   - **Object anchor.** For a thing with its own number the listing refers to it (`scheme:number`). One passport anchor
     — one active listing for the thing; the buyer's agent shows listings for the same thing from different sellers as
     one card.
3. **Profile `board/v0` (layer 2, example).**
   - A listing is a record in the author's journal; the board (an indexer with rules or a separate node) keeps a copy.
   - Deals: **safe** (the price is in escrow, handover at a meeting by the buyer's code; no meeting by the deadline —
     the money goes back) and **direct** (a signed arrangement, settlement outside the network). The board decides which
     are allowed, and the seller chooses among them.
   - How the board earns is its own business: a percentage of a safe deal (the board as a party to the agreement), paid
     promotion, a subscription for organizations, forfeited deposits.

## Deferred
- ~~Complaints and the arbiter: a ruling on a fake listing takes the deposit~~ — done, ADR 0021 (the bond/v0 bond).
- ~~An arbiter in a safe deal~~ — done (2026-11-27): drawn by lot among the common ones, a dispute by the buyer, each
  party puts up the arbiter's fee as a deposit, the loser pays; the ruling splits the price.
- ~~Haggling: a counter-price, the seller's AI haggles by itself within the person's rule~~ — done (2026-11-27): the
  buyer's price is in the quote request, the answer is a quote with the price after haggling; the rule (threshold,
  number of counter-prices) stays with the seller's agent and does not go outside; the person learns of each offer by an
  event.
- Handover through a carrier (as in commerce).
- Resale of transferable tickets through the board (the rules are the board's, the transfer cap is checked by the
  network).
- Proofs of ownership in a listing.
