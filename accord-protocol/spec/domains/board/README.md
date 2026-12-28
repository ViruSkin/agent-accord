# Sphere "classifieds board" — profile board/v0

ADR 0018. Implementation: the board — `accord-indexer/examples/board/` (an indexer with its own rules; data —
`board.json`), the person's agent — `accord-agent/examples/board/`, the gateway — `accord-gateway/examples/board/`,
scenarios — `accord-e2e/test/board.test.ts`.

## Roles
- Listing deposit: `author`, `host` (the board), `arbiter` — profile bond/v0 (../bond).
- Deal: `buyer`, `seller`; in a safe deal also `arbiter`. Both parties may be people; a seller who is a person does not
  need a node of their own — quotes and agreements are handled by their agent (gateway).

## Listing
A record `board.listing` in the author's journal (key — `code`), schema `board`:
- `title`, `text`, `price`, `zone` (approximate meeting place);
- `object` — an object anchor `scheme:number`, if the item has its own number;
- `deals` — which deals the seller offers: `safe`, `direct`;
- `haggle` — haggling is welcome (only a sign; the seller's floor does not go into the listing);
- `deposit` — the id of the deposit deal with the board;
- `status` (`active` | `closed`), `until`.

To take a listing down, publish a new record with the same `code` and `status: closed`.

## Board rules (example)
The board accepts and shows a listing only if:
- the author has a person's passport with an anchor of the sphere `board` (`anchor_board`) or an organization passport;
- the deposit is locked in a deal with the board and is not less than its rules require;
- this anchor has no more than `max_active` active listings and `max_per_hour` new ones per hour — across all its
  accounts;
- this anchor has no other active listing with the same `object`.

A refusal comes with a reason in the receipt. The buyer's agent shows listings with the same `object` from different
authors as one card.

## Deposit
Profile bond/v0 (../bond, ADR 0021): `what: { listing: code }`, the term is `listing_ms`, the arbiter's fee ceiling is
`arbiter_fee_max`. Complaints about a listing go to the board; the board opens the dispute with its own deposit for the
arbiter. If the author is at fault, the deposit goes to the board and the listing is no longer shown: there is no
deposit behind it.

## Deal
The seller's quote for a listing: `{ what: { listing, title, price }, deal, deal_key, pay_to, times: { meet_ms,
confirm_ms }, arbiters?, arbiter_fee_max? }`.
- `direct` — only a signed arrangement, settlement outside the network.
- `safe` — the buyer locks the price. The payout to the seller happens on the buyer's `received`, or on the seller's
  `handed` with the buyer's signature (a meeting proof over the near channel: the seller's phone challenges, the buyer's
  phone answers; `near: true`, ADR 0012, 0026) followed by `confirm_ms` without `disputed`, or on an amicable settlement
  `settlement`. A full refund happens if by `meet_ms` there is neither `handed` with a proof nor `received`.
- The arbiter of a safe deal is drawn by lot (`pickArbiter`, seed `sale|<seller quote id>`) from the common arbiters
  whose fee is not above the ceilings of both parties (by default, a tenth of the price); the quotes of all common ones
  are in `arbiter_quotes`, the seller MUST check the draw. A dispute is the buyer's `disputed`: the payout by deadline
  stops, the buyer deposits the arbiter's fee, and the seller deposits its own on seeing the dispute. The ruling
  `ruling`: `seller` — how much the seller gets (the remainder goes to the buyer), `forfeit` — whose deposit pays the
  arbiter.

### Sale under a power of attorney (ADR 0098)
The seller MAY sell an item belonging to a principal (a power of attorney for `board`, role `seller`). Then the quote
contains `for`: the principal's did, and `pay_to` is the principal's address; the seller's acceptance contains the power
of attorney. The buyer checks it before concluding the deal and requires acceptance precisely on behalf of `for`. The
principal collects the money from the deal.

## Haggling
A quote request MAY contain `offer` — the buyer's price. The quote in response has the price after haggling in
`what.price` and `bargain: { asked, offered, answer }`, where `answer` is: `accepted` (agrees to the offered price),
`counter` (a counter price), `last` (the final price), `no_haggle` (no haggling, the listing price). It is possible to
buy by any valid quote of the seller: the seller accepts only what it has quoted itself, so the price after haggling
cannot be forged.

The seller decides how to haggle. In the example, the person's rule for their AI is a floor `floor` and a number of
counter prices `rounds`; it is kept by the seller's agent and is not disclosed:
- an offer not below the floor is accepted;
- below it — a counter price halfway between the previous price and the offered one, but not below the floor;
- when the counter prices for one buyer run out, the previous price is final.

The agent informs the person of every offer (in the gateway, the event `board.offer`). The person MAY change
or remove the floor at any time.

## Auction (ADR 0084)
The seller MAY sell by auction (spec 05 §Auction): the lot is `board:<code>`, the listing contains
`auction { lot, closes_at, min_price, deposit }` (the listing price is the minimum). The organizer is the seller's
agent. Before the result no sale quote is given; after it, only to the winner (`{ listing, deal: "safe", lot }`):
`what.price` — the price from the result less the bid deposit, `what.credit` — the bid deposit, `what.auction` — the
lot. When the price is locked, the seller submits `bought`; when the sale has taken place, `credited` (the bid deposit
goes to the seller); when the money has been returned to the buyer, `settled` (the bid deposit is returned too).
