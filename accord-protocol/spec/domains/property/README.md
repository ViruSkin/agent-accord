# Profile `property/v0` — transfer of title

The sale of property whose title is recorded by a registry: homes, land, cars, motorbikes, boats. Decision — [ADR
0078](../../../../accord-project/decisions/0078-domain-property.md). The core does not change: registration is a fact of
the registry role, refusal and expiry are cancellations of lines, the transfer of the property itself is an on-site
handover ([ADR 0076](../../../../accord-project/decisions/0076-on-site-handover.md)).

## Roles

| Role | Who | What they do |
|---|---|---|
| `seller` | a person or an organization — the owner according to the registry | quote, handover of the property, application to the registry |
| `buyer` | a person through an agent, or an organization | pays; confirms the handover by a meeting |
| `registry` | an organization with the claim `title_registry` | statement, duty and fee, registration or refusal |
| `arbiter` | mandatory, drawn by the network from the common ones after a dispute (spec 06); not a role of the agreement | a dispute over the handover |

## Title document

The type `property.title` is one for all spheres (it is also used to show the right to let a home and to accept guests).
The document's holder (`holder`) is the owner of the property. Fields: `property` (the object's number in the registry),
`kind` (`realty`, `land`, `vehicle`, `vessel`), `description` (address, chassis number). Signed by the title registry.
On a transfer the registry MUST revoke the previous document in the network (`document.revoke`, spec 09) and issue a new
one to the buyer.

## Catalog

An indexer with the schema `property`, record `property.listing` (key `property`): kind, description, price, place; for
a car — make, model, year, mileage, for a home — floor area. The indexer does not check the seller's title.

## Quotes

- **Seller** (`SellerQuoteTerms`): `property`, `kind`, `description`, `price`, `handover_ms` (the handover deadline from
  the payment lock), `title` — a presentation of the title document (fields `property`, `kind`, `description`),
  `registry` (`did`, `url`) — the registry that issued the document, the passport, arbiters and the arbiter's fee limit,
  `deal_key`, `pay_to`.
- **Registry** (`RegistryQuoteTerms`) for the request `{ property, price }`:
  - `statement` — the **registry statement**: `property`, `kind`, `description`, `owner` (the owner's key, without a
    name), `title` (the digest of the current document), `encumbrances` (`pledge`, `arrest` — a seizure; who imposed it,
    when), `at`;
  - `fee` — the fee, `duty` — the duty (a share of the price by law), `term_ms` — the registration period from the
    payment lock;
  - `requires.fields` — which fields of the buyer's passport are needed for the entry; the registry's passport,
    `deal_key`, `pay_to`.

The quote is signed by the registry, so the statement in it is signed and fresh.

## Checks by the buyer's agent

The agent MUST refuse the deal if:
- the title document is not presented by the seller, is not a `property.title`, is not signed by a title registry, or is
  for another object;
- registration is offered at a registry other than the one that signed the document;
- in the statement the owner is not the seller, the document's digest does not match the one presented (the document was
  replaced or revoked), or there is an encumbrance;
- the price differs from the listing, the duty is not computed from this price, or `handover_ms` ≤ `term_ms`.

The full price, `price + duty + fee`, is shown to the person before the deal.

## Agreement

Roles `seller`, `buyer`, `registry`; the quotes of the seller and the registry; an arbiters' lot. In `terms`:
`property`, `buyer_credential` — the buyer's passport, only `requires.fields`, sealed for the registry, `payment`
(`chain-escrow`). The seller's consent is its signature of the agreement; there is no separate application.

The registry MUST refuse acceptance if the seller is not the current owner according to the registry, there is an
encumbrance, the price in the seller's quote is not the one the duty was computed from, or the plan does not match the
profile.

## Payment plan

The payer is `buyer`. Deadlines count from the payment lock: `register_ms` = the registry's `term_ms`, `handover_ms` is
the seller's.

| # | To | Released | Cancelled |
|---|---|---|---|
| 0 | `seller` — the price | registration and handover without a dispute; or registration and the handover deadline without a dispute; or the arbiter's ruling (`price`) | refusal or expiry without registration — if the property was not handed over; if it was, after the handover deadline; without a dispute |
| 1 | `registry` — the fee | `registered` or the ruling (`fee`) | refusal or expiry without registration |
| 2 | `registry` — the duty | `registered` or the ruling (`duty`) | the same |
| 3 | `arbiter` (from the deposits) | the ruling | there is no dispute and the deal has ended |

- `registered` (registry): `{ about }` — the digest of the buyer's new title document.
- `refused` (registry): `{ reason }`.
- `handed` (seller) with the buyer's meeting proof over the near channel (`cosigned … near`) over the hash of the act.
- `disputed` (any party), `ruling` (arbiter): `price`, `fee`, `duty`, `forfeit`.
- `refund_all`: the seller's fact `refund` — while nothing has been paid out.

## Steps

1. The agent finds a listing, takes the seller's quote, checks the title document.
2. The agent takes the registry's quote — the statement — and checks it (see above); gathers the arbiters' lot.
3. Agreement; the buyer locks the price, the fee and the duty in three lines. The registry keeps the case under the deal id (the hash of
   the signed offer): an identifier chosen by the author does not name a case.
4. The seller sees the price line for its amount (only the seller sees it), posts the guarantee of the arbiter's fee and
   submits to the registry the application `property.register` `{ agreement }`.
5. The registry sees its lines for the fee and the duty with the amounts from the quote, and the seller's application.
   It registers at once or after a check by a person — within `term_ms`.
6. Registration: encumbrances are checked once more (if any have appeared — `refused`); the previous document is revoked
   in the network, the new one is with the buyer, the fact `registered`. The fee and the duty go to the registry.
7. Handover of the property: the seller draws up an act (`property`, `items`, `photos`, `mileage_km`), the buyer's device
   confirms the meeting only over an act for this object. Steps 6 and 7 may go in either order.
8. With registration and handover, the price goes to the seller. If there is no handover by the deadline and no dispute,
   the price goes to the seller (the keys were given without an act). If the property was not handed over, the buyer
   opens a dispute before the handover deadline.
9. The buyer collects the new document from the registry (`document.fetch`) and checks it against the digest in the fact.

## Preliminary agreement and earnest money (ADR 0079)

The buyer MAY ask for a preliminary agreement: `preliminary: true` in the quote request. A seller that agrees answers
with `earnest: { amount, due_ms, counter_ms }`; one that does not agree refuses. The plan is the general rule (spec 05
§Earnest money) on top of the plan above: `to = seller`, `rest` = price − earnest money + fee + duty, `counter` = the
earnest money, `success` — registration and handover without a dispute, or registration and the handover deadline
without a dispute, `void` — the registry's refusal or expiry. Payout numbers: 4 — the earnest money, 5 — the
counter-earnest.

- On opening, the buyer locks only the earnest money. The seller, having seen it for its amount, posts the counter-earnest
  (payout 5 to the buyer) together with the guarantee of the arbiter's fee.
- By the deadline `due_ms` the buyer pays the balance as a deposit: the price without the earnest money (payout 0), the
  fee and the duty (1, 2). The seller sees payout 0 for the amount "price − earnest money" and applies to the registry;
  then steps 5–9 follow.
- The registry and handover deadlines count from the balance deadline (shifted by `due_ms`).
- If the buyer withdraws (`withdraw`) or does not pay the balance, the earnest money goes to the seller; if the seller
  withdraws before the balance is paid, the buyer gets the earnest money back and the counter-earnest.

## Pledged property (ADR 0080)
- A seller whose property is pledged states `payoff: { lender, url }` in the quote. The buyer's agent MUST check that
  the pledge in the statement is of precisely this bank and that there are no other encumbrances, and request the bank's
  quote, attaching the seller's quote (`seller_quote`). The bank MUST NOT state the amount of the debt without a signed
  quote of the borrower for this object.
- The bank's quote: `{ property, borrower, payoff, credential, deal_key, pay_to }`. `borrower` is the seller.
- Roles: seller, buyer, registry, lender. The plan: a fifth payout `payoff` (number 4) to the bank,
  `amount_from` the arbiter's ruling `payoff`, release — `registered` or the ruling, cancel — as for the duty. With
  earnest money, its payouts come after.
- The price line to the seller is `price − payoff − earnest money`; if the debt is not less than the price, there is no
  deal.
- On seeing exactly the debt amount in its line, the bank MUST submit the fact `payoff_locked`. The registry MUST NOT
  register before this fact; on registration it lifts this bank's pledge by the same action. Any other encumbrance means
  a refusal.

## Purchase on credit (ADR 0081)
- The buyer's agent requests the bank's quote: `{ credit: { property, amount }, seller_quote, registry_quote }`. The
  bank MUST check the quotes and the statement (no encumbrances except the pledge of the seller's bank) and not lend
  more than its share of the price. The bank's quote: `{ property, borrower, amount, credential, deal_key, pay_to }`,
  `borrower` is the buyer.
- Role `creditor`. The plan: a payout to the seller `from_deposit: creditor` after the payoff payouts, `amount_from` the
  ruling `loan`, release and cancel as for the price. The buyer's price line is `price − payoff − loan` and MUST be
  greater than zero.
- The bank deposits the loan on the event of the deal opening. The seller applies to the registry when both parts of the
  price have arrived.
- On registration the registry records the pledge of the buyer's bank. A loan and earnest money in one deal are not
  supported yet.

## Loan repayment (ADR 0082)
- The quote of the buyer's bank contains `schedule: { period_ms, principal[], amounts[] }`; the sum of `principal` MUST
  equal the loan, `amounts[k] ≥ principal[k]`. Payment k is at the moment `start + (k+1)·period_ms`, `start` is the time
  of the fact `registered`.
- A payment is a separate agreement (spec 05 §Recurring payments): roles `borrower`, `creditor`; `terms: { credit, k }`,
  `k` is a number or `"rest"`; the plan is one immediate payout to the bank. The bank's quote:
  `{ credit, k, amount, deal_key, pay_to }`.
- The bank MUST accept only the next unpaid payment or the rest (`rest` — the sum of the unpaid `principal`).
  The agent MUST NOT pay an amount that is not in the schedule.
- When the loan is repaid, the bank lifts its pledge with the message `property.lift { property, kind: "pledge" }` to
  the registry; the registry lifts only the sender's pledge.

## Seller installments (ADR 0085)
- The buyer asks the seller for a quote with `installments: amount`; the seller, if it agrees, answers with
  `installments: { amount, schedule }` (amount is not more than its share of the price, the schedule is as in §Loan
  repayment).
- The price line to the seller is `price − payoff − amount`; it MUST be greater than zero. Installments together with a
  loan or earnest money are not supported yet.
- On registration the registry records the seller's pledge. The payments are `borrower`/`creditor` agreements
  (`creditor` is the seller) with a reference to the purchase deal; when they are repaid, the seller lifts the pledge
  (`property.lift`).
- If a payment is overdue, the seller MAY foreclose (§Foreclosure) as the pledge holder: warrant `for` — the seller.

## Foreclosure (ADR 0083)
- The bank passes `property.foreclose { warrant }` to the registry: a court warrant (section 11) with
  `scope.order = { action: "foreclose", object: property, for: bank }`, `to` — the registry. The registry MUST check
  that the court is one of its `courts` and that the object carries the bank's pledge, and records the encumbrance
  `foreclosure`.
- The bank's quote (`{ foreclosure: property }`): `{ property, kind, description, price, debt, owner, owner_pay_to,
  warrant, registry, credential, deal_key, pay_to }`. The buyer's agent MUST check the warrant, the court, the statement
  (the owner is `owner`, the encumbrances are only this bank's) and `debt < price`.
- Roles: buyer, seller (the bank), registry; `keys.owner` is the former owner. The plan: the debt to the bank, the
  remainder (to the owner's address), the fee, the duty; the debt, the remainder and the duty are one deposit by the
  buyer; the payouts are on `registered` and `deposited { buyer, min: price + duty }`; on refusal or expiry everything
  goes back.
- The registry MUST check `owner_pay_to` against the address from the deal by which the object was recorded to the
  owner, and register only with a proven amount of the buyer's deposit ≥ `price + duty`. Registration lifts the bank's
  pledge and foreclosure.

## Foreclosure auction (ADR 0084)
The bank MAY sell under foreclosure by auction (spec 05 §Auction): the minimum price is not below the debt plus one
unit; only the winner gets the sale quote (`{ foreclosure: property }`), the price is from the result, `credit` is the
winner's bid deposit: the debt line and the buyer's proven deposit are smaller by this amount (the remainder to the
owner does not change). When the balance is locked, the bank submits `bought`; on registration, `credited`; on refusal,
`settled`.

## Encumbrances

Kept by the registry. A pledge is recorded at the pledge holder's request, a seizure by a court warrant (as in ADR
0061); it is lifted by whoever imposed it. With an encumbrance the registry neither gives acceptance nor registers.

## Deferred

A debt greater than the price; a loan together with earnest money; shares and joint ownership; sale under a power of
attorney; reversal of an entry by an arbiter's ruling; hidden defects; sale through a classifieds board; a gateway for
AIs.
