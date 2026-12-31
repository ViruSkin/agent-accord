# Profile `commerce` — commerce with delivery

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decisions in `accord-project/decisions/`: 0002
(sphere), 0003 (channel), 0004 (payment), 0005 (schemas are defined by the indexer).

The profile describes the **deal**. Catalog data is described by the schema of the product indexer.
The section "Example schema" below is a sample of such a schema, not a mandatory standard.

## Roles

| Role | Who | Acts through |
|---|---|---|
| `buyer` | A person | Agent |
| `seller` | A shop; a composite order has several | The shop's node |
| `carrier` | A carrier; in international delivery, a chain of them (legs) | The carrier's node |
| `arbiter` | An arbiter in case of a dispute, named in advance | The arbiter's node (`accord-arbiter`) |

If the shop delivers itself, one participant holds the roles `seller` and `carrier`.

## Passports (section 09)
- An indexer MAY require an organization passport when a shop or a carrier
  registers.
- An agent MAY require an organization passport from the seller and the carrier before a deal.
- A shop MAY require an agent passport from the buyer.

## Scenario

1. **Schema.** The shop's node requests the indexer's product schema and converts
   its data to it.
2. **Registration.** The shop publishes in its journal, and passes to the indexer,
   a shop profile, locations (warehouses, branches) and catalog listings that refer to
   the schema hash. It gets a receipt for each record. Price and stock updates are
   new records. A carrier registers with its own indexer in the same way.
3. **The person's request.** Free text, a shopping list, "pick a few and show me",
   a photo — anything. The agent interprets all of it and builds
   structured queries by the indexer's schema with a **search area** instead of an address.
4. **Search.** The indexer returns a signed response. If the variant axes are not set,
   results are grouped by product.
5. **Choice and order plan.** The agent chooses products and decides how to assemble the order
   (see "Composite order"). If the person asked to "show me", the agent waits for their choice.
6. **Quotes.** The agent asks the shops' nodes directly for current prices, stock and a reserve,
   and the carriers' nodes for cost and delivery times.
7. **Agreement.** All roles sign (section 04). Each role sees only its own part
   (see "Who sees what"), the address goes to those who need it (see "Address").
8. **Payment.** The buyer locks the amount in escrow (for goods sold by weight, the maximum including the tolerance).
9. **Fulfillment.** Facts of fulfillment:
   - `seller`: `picked` — assembled, with the actual weight and amount if the product is sold by weight;
   - `seller`: `handed_over` — handed over for delivery;
   - `carrier`: `picked_up`, `in_transit`, transfer to the next leg, `delivered`. When handing the order over in person,
     the courier puts into `delivered` the buyer's **meeting proof**, obtained over the near channel: at the door the
     courier challenges the buyer's phone and the buyer confirms (`near: true`, ADR 0012, 0026). A payout by the
     confirmation deadline (the buyer is silent) happens only on `delivered` with a meeting proof; without it, only on
     the buyer's `received`, an amicable settlement or the arbiter's ruling;
   - `buyer`: `received`.
10. **Settlement and statements.** The ledger pays each recipient its share.
    The buyer leaves statements about the shops and the delivery.

## Sale units: piece, packaged, by weight

| Kind | Example | How it is sold | Price in the schema |
|---|---|---|---|
| Piece | Trainers, a T-shirt | In whole pieces | per piece |
| Packaged | Juice 0.95 l and 1 l; cereal 800 g | By piece, the quantity in the package is fixed | per piece + **price per unit of measure** (per litre, per kg) for comparison |
| By weight | Cheese, fruit, meat | An approximate quantity is ordered | per kg (l, m) + **tolerance** (for example ±10%) |

- **Different packages of one product** (0.9 l and 1 l) are variants with the axis "volume". The agent
  compares them by price per litre.
- **Goods sold by weight.** The agreement holds the ordered quantity, the price per kg and the tolerance. Escrow
  locks the amount at the upper bound of the tolerance. When assembling the order the shop signs the fact
  `picked` with the actual weight and amount. The actual amount is paid out, the difference
  is returned.

## Locations (warehouses, branches)

- A shop is one participant and may have many **locations**. Each location is a record with
  an address and opening hours.
- Stock and possibly the price are given **per location**. The indexer searches with the search
  area in mind and finds the nearest locations.
- The agreement names the dispatch location.

## Urgency and composite order

Every listing in the schema MAY have **delivery constraints**: maximum time, storage
conditions (cold, frozen), fragility. For groceries it is "fast and cold"; a T-shirt
from another continent has no constraints.

How to assemble the order is decided by the **agent**. The protocol offers three options:

| Option | How | When it makes sense |
|---|---|---|
| **One location** | Everything from one shop, one delivery | Perishables, almost everything is available in one place |
| **Several orders** | A separate agreement with each shop and its own delivery | Products with different time frames (groceries today, a T-shirt in a week) |
| **Combined route** | One carrier collects from several locations: an agreement with N sellers and one carrier | Several shops close to each other, one delivery is needed |

The agent compares the options by price, time and constraints. In its quote the carrier
states whether it can take a combined route and meet the storage conditions.

## Address

- The indexer sees only the **search area**.
- The exact address is encrypted in the agreement **for the roles that need it**. Which ones
  depends on the delivery method:
  - local courier delivery — only the courier;
  - international delivery — the shop may need it too (customs declaration),
    and so may each delivery leg.
- The carrier states its address requirements (what is needed: address, name, phone; and for whom)
  in its quote. The agent sees them before signing and decides whether to agree.

## Who sees what (v1)
The rule from section 04: each party gets its own part. Status: implemented in the profile `commerce/v1`
(`accord-node/examples/commerce.ts`, `accord-agent/examples/commerce/`), payment is shielded escrow of the Accord Network.

| Role | Sees | Does not see |
|---|---|---|
| `buyer` | everything: it is their order | — |
| `seller` | its own products and their price, its payout, the parcel, who carries it | the buyer's address (except in international delivery), the delivery payment, other sellers' products in a composite order |
| `carrier` | the parcel, the dispatch location, the recipient's address and phone, its payout, the declared value (if it is liable for the cargo) | the contents and prices of the products, payouts to others |
| `insurer` | the coverage amount and its premium | the contents, the address, other payouts |
| `arbiter` | in a dispute — the agreement and what the parties have disclosed | before a dispute — the deal itself |

- In the shop's quote the **parcel** is open (the shop and the carrier check it against each other), while the
  **contents and prices** are sealed for the buyer and the shop.
- In the carrier's quote the **delivery price** is sealed for the buyer and the carrier.
- The **declared value** (`parcel.declared_value`) is as in the post: an upper bound of the cargo's value, without its
  contents. It is stated only if the carrier has declared in its card that it is liable for the cargo
  (`liability: declared_value`). The carrier uses it to decide whether to take the parcel and how to carry it. If the
  cargo is insured by an insurer and the carrier is liable only up to its own payment, the declared value is not needed.
- **Transport restrictions** (for example, lithium batteries) are open attributes of the parcel, without
  the product name.

## Payment in commerce/v1 — shielded escrow of the Accord Network
- **In the quote** each party (shop, carrier, arbiter, insurer) gives a one-time deal key
  `deal_key` and a shielded payout address `pay_to`.
- **Kinds of tax** (ADR 0135): a shop MAY put the terms of tax into the sealed goods of its quote (`tax: { parts, salt }` and the kind of each item, `items[].tax`; the shares are the prices by kinds and add up to `goods_max_total`) and their hash into the open part (`tax`). Then the seller's payout
  has this hash in the plan; the buyer MUST check that the terms fit it and the kinds of the items, and MUST put them into the opening of the shop's line.
- **In the agreement** `terms.payment = { mode: "chain-escrow", chain, chain_url, currency, plan, keys, pay_to }`.
  The plan has no amounts, the payout numbers are the same for everyone:

  | No. | To | From | When |
  |---|---|---|---|
  | 0 | the shop | the buyer's lock | "received", the period after "delivered" without a dispute, an amicable settlement, the arbiter's ruling |
  | 1 | the carrier | the buyer's lock | the same |
  | 2 | the arbiter | the parties' deposits (the loser pays) | the arbiter's ruling; cancelled without a dispute |
  | 3 | the insurer | the shop's deposit | as 0 |
  | 4 | the shop (indemnity) | the insurer's deposit | only the arbiter's ruling |

  A full refund happens if the shop has not handed the order over by the deadline or the buyer cancelled the order
  before handover (§Cancellation).
- **Amounts are in the lines.** The buyer locks lines 0 and 1. The shop and the carrier, having received the opening of
  their line and checked the amount against the quote, make their deposits themselves: the arbiter's fee, and for the
  shop also the insurance premium. The insurer deposits the coverage. Each party collects its own line itself.
- **Amounts in facts** — the actual amount after assembly, the shares in the arbiter's ruling, the amicable settlement —
  are hashes. The openings go to those the amount concerns.
- **An arbiter in the lot** is eligible if its fee is not greater than the absolute ceiling (`max`) of each party.
  The deal amount does not need to be known; it is sealed in the arbiter's quote for the buyer. There is one
  quote from each arbiter.
- **The carrier** checks the zone, the service and the delivery time in the offer against its own quote before accepting.
- **The buyer's agent** checks the shop's quote against its request and the signed listing: the goods, the quantity, the price.

## Pickup (v1)
A shop MAY hand over an order at its own location instead of delivering it. This is a way of receiving goods within the
same sphere, not a separate sphere.

- **What the shop declares.** The shop defines the ways of receiving an order (`delivery`, `pickup` or both). A listing
  MAY have the field `fulfillment` — only these ways for it (for example, a product for pickup only); without the field,
  the shop's ways apply. Pickup is only from locations of kind `store` and `pickup`, not from a warehouse.
- **Quote.** The buyer requests `{ items, fulfillment: "pickup", near }`; `near` is their area. The shop chooses the
  nearest location that has everything and states it openly in the quote: `fulfillment: "pickup"`, `pickup_at` (code,
  name, coordinates, address, hours). There is no parcel and no cargo insurance.
- **Agreement.** The roles are `buyer` and `seller`; if there are common arbiters, there is a lot (spec 06). There MUST NOT be other
  roles. There is no address. In the terms: `fulfillment: "pickup"`, `pickup.at` — the location from the shop's quote;
  the shop MUST check it against its quote. Screening of the arbiters is by
  the ceilings of the shop and the buyer.
- **Facts of fulfillment:**
  - `seller`: `picked` — for goods sold by weight, as with delivery; `ready` — the order is ready for collection;
  - `seller`: `collected` — handed over. The shop puts into it the buyer's **meeting proof**, obtained at the counter
    over the near channel: the terminal challenges the buyer's phone and the buyer confirms (`near: true`, ADR 0012,
    0026);
  - `buyer`: `received`.
- **Payment plan** (payout numbers):

  | No. | To | From | When |
  |---|---|---|---|
  | 0 | the shop | the buyer's lock | "received"; the period after `collected` with a meeting proof without a dispute; an amicable settlement of the buyer and the shop; the arbiter's ruling |
  | 1 | the arbiter | the parties' deposits (the loser pays) | the arbiter's ruling; cancelled without a dispute |

  **Full refund**, if the order has not been handed over (there is neither `collected` with a meeting proof nor
  `received`) and:
  - the shop has not signed `ready` by the deadline `handover_ms`;
  - or the buyer has not collected the order by the deadline `pickup_ms` (5 days from the lock by default).

  - or the buyer cancelled the order (`cancel`) before it was handed over.

  Both deadlines are one-shot triggers of the network. "Handed over" without the buyer's code does not prevent a refund.

### The exact form
**The request** is the body of `node.quote.request`: `{ items: [{ product_code, sku, quantity }], fulfillment?: "delivery" | "pickup", near?: { lat_e6, lon_e6 }, ship_from? }`; without `fulfillment` —
delivery. `quantity` is in pieces, for goods by weight — in units of `measure`.

**The terms of the quote:**

| Field | What |
|---|---|
| `goods` | sealed for the buyer and the shop: `{ items: [{ product_code, sku, title, sale_unit, quantity, unit_price, total, max_total, tax? }], goods_total, goods_max_total, tax? }`; a price is `{ amount, currency }` |
| `fulfillment` | `delivery` or `pickup` |
| `pickup_at` | pickup: `{ code, name, geo, address?, hours? }` |
| `ship_from`, `parcel` | delivery: `{ code, name, geo }` and the parcel |
| `reserved_until`, `hold` | until when the goods are kept; the `id` of the request |
| `deal_key`, `pay_to` | the key of the role and the shielded address `{ did, owner, view? }` |
| `arbiters`, `require_arbiter`, `arbiter_fee_cap` | `[]`, `false` and the ceiling if the shop names no arbiters |
| `pay_by?`, `returns?`, `insurance?`, `tax?` | by when to pay (section 04), returns, cargo insurance, the hash of the terms of tax |

**The terms of the offer** for pickup without an arbiter: `seller_quote` (the `id` of the shop's quote), `fulfillment`, `goods`, `pickup: { at }`, `total_max` (sealed for the buyer), `payment`, and the empty lot:
`arbiter_pool: []`, `arbiter_fee_cap`, `arbiter_quotes: []`, `arbiter_urls: {}`. `goods` is the same contents sealed **anew** by the author of the offer: the shop MUST open them and compare the items and
`goods_max_total` with those of its own quote; comparing the ciphertexts would refuse everyone.

**The plan** is the same for all, and the parties compare it as a whole. A party MUST refuse a plan with any other condition: an extra branch may take the goods and the money. For pickup without an
arbiter, with `C` = `{ "cosigned": { "fact": "collected", "by": "seller", "with": "buyer", "near": true } }` and `R` = `{ "fact": "received", "by": "buyer" }`:

```json
{ "payer": "buyer",
  "payouts": [{ "to": "seller",
    "amount_from": [{ "fact": "settlement", "by": "buyer", "field": "seller" }, { "fact": "picked", "by": "seller", "field": "amount" }],
    "release": { "any": [R,
      { "all": [C, { "after": { "fact": "collected", "by": "seller", "ms": 259200000 } }, { "not": { "fact": "disputed", "by": "buyer" } }] },
      { "agree": { "fact": "settlement", "by": ["buyer", "seller"] } }] } }],
  "dispute_event": "disputed", "settlement_event": "settlement",
  "refund_all": { "any": [
    { "all": [{ "deadline": { "ms": 172800000 } }, { "not": { "fact": "ready", "by": "seller" } }, { "not": C }, { "not": R }] },
    { "all": [{ "deadline": { "ms": 432000000 } }, { "not": C }, { "not": R }] },
    { "all": [{ "fact": "cancel", "by": "buyer" }, { "not": C }, { "not": R }] }] } }
```

The periods in v1: `confirm_ms` 3 days, `handover_ms` 2 days, `pickup_ms` 5 days. A shop MAY work with others only if the buyer knows them beforehand; the quote does not carry them yet. The plans for delivery, with an
arbiter and with insurance are in [../../../test-vectors/v0/commerce-plans.json](../../../test-vectors/v0/commerce-plans.json).

## Listings that require a document (v1)
ADR 0014. A listing MAY be sold only against a holder document (spec 09 §Holder documents) — for example, a prescription
in a pharmacy. In the listing: `requires_document: { type, fields, quantity_field? }`.
- The buyer puts `documents` into the quote request — presentations of documents, only the fields needed.
- The shop MUST check:
  - the document, its holder (the one making the request) and the signers' passports;
  - that `fields` match and the quantity is not greater than `quantity_field`;
  - its own rule about signers;
  - that the document can still be used.
- The shop MUST record the document use in the network before giving the goods away (`collected` or `handed_over`). If
  the use is not accepted, the goods are not given away and the deal returns the money by the deadline.

## International delivery — a chain of legs

```
Shop ─► leg 1: long-haul carrier ─► leg 2: sorting center ─► leg 3: local courier ─► buyer
```

- Each leg is a separate `carrier` role in the agreement with its own share of the payment.
- A transfer between legs is recorded by facts of fulfillment from both sides: "handed over" and "accepted".
- Escrow pays each leg its share after its section is confirmed or at
  the end, according to the agreement terms.

## Example schema of a product indexer (sketch)

The working version is `accord-indexer/examples/goods-indexer/schema.json`, based on meta-schema v0
(section 03). The sketch below is the original idea.

```yaml
schema: shop-goods/v0          # identifier = hash of the contents
category: apparel.tshirt
fields:
  brand:        { type: string, filter: true }
  title:        { type: text,   search: true }
  print:        { type: string, filter: true }          # theme of the print
  images:       { type: image[], search: semantic }
  size:         { type: enum[XS,S,M,L,XL,XXL], filter: true }
  color:        { type: color, filter: true }
  sale_unit:    { type: enum[piece,packed,weight] }
  price:        { type: money, per: piece, filter: range }
  stock:        { type: integer, per: location }
  delivery_constraints: { max_hours: integer?, storage: enum[ambient,cold,frozen]? }
variant_axes: [size, color]    # can be searched without them — results are then grouped by product
required: [brand, title, price, sale_unit]
terms: { max_listings: 100000, update_min_interval: 60s }
```

## Decided
- **Substitutions during assembly** (the wanted variant is missing, there is a similar one) are decided by the agent
  with its person. This is not part of the protocol: the protocol only carries the substitution offer and the answer to
  it.

## Reserve
The reserve holds until the quote's deadline (`reserved_until`, signed by the shop in the quote): during this time the
shop does not sell the reserved goods to others. Once the agreement is concluded the goods count as sold. If the order
is cancelled or not paid by the quote's `pay_by` (section 04), they are in stock again.

## Cancellation (v1, ADR 0041)
- The buyer MAY cancel the order with the fact `cancel` until the shop has handed it over for delivery (`handed_over`) or
  given it out at the counter. The network returns the money in the same block; the shop's consent is not needed.
- The network decides the order of events: whoever gets into a block first. The shop MUST record `handed_over` in the
  network before giving the parcel away: after a cancellation the network will not accept such a fact, and the parcel
  stays with the shop.
- A cancellation after handover changes nothing: what follows is receipt, a dispute or an amicable settlement.

## Purchase return (`commerce/return/v1`, ADR 0041)
- **Rules** — in the shop's quote, openly: `returns: { days, bring_ms }`; without the field there are no returns. Since
  the quote is in the agreement, the rules are signed.
- **Return quote** `{ return_of, items? }`: only to the buyer of this purchase, after the deal is closed, no later than `days`.
  `items` — `[{ sku, quantity }]`, a part of the purchase (ADR 0137); without it — everything that is left. In the reply: `refund` `{ amount, currency, items, tax? }`, sealed for the two of them, the location to bring the goods to
  (not a warehouse), the period `bring_ms`. The buyer MUST check that `items` are the ones asked for. Goods sold by weight are NOT returnable; the other goods of the same order are.
- **Several returns.** The shop MUST count the returns of a purchase that are done or under way: no more goods than were bought, no more money than was received. A return whose goods were not brought in time does not count.
  The shop MUST check this again when it accepts the agreement and before it locks the money; a quote from before another return is refused.
- **The amount** is the price of the goods in the purchase agreement. If the shop received less for the goods than their price, the shortage is divided among them in proportion to the price (in an order with goods by weight it is first taken to be theirs); all returns together give exactly what was received.
- **Agreement** `buyer`/`seller`, the plan — **the shop pays**:

  | No. | To | From | When |
  |---|---|---|---|
  | 0 | the buyer | the shop's lock | the buyer's fact `handed_back` with the shop's meeting proof |

  If the goods are not brought by the deadline, the amount goes back to the shop (a one-shot trigger of the network).
- **At the counter** the buyer's phone issues the meeting challenge, the shop's terminal inspects the goods and confirms
  acceptance. The buyer MUST NOT hand the goods over until the shop's line for the full amount is locked. The shop's signature stays with the buyer, who submits it to the network. The shop cannot take the goods
  and withhold the money, and the buyer does not get the money without giving the goods back.
- **Whom the money goes to** (ADR 0139). The buyer's agent MUST put into `pay_to.buyer` of the return the address that is in the purchase: the money comes back to whoever paid: a joint purse, a principal whose allowance paid (ADR 0147). The shop MUST check it. The return may be arranged by the buyer or by the principal
  named in the purchase (section 04 §What the principal is told), or by whoever holds the buyer's key: `acting` in the request for the quote
  (section 04 §Acting by the key of the role). The shop MUST send the buyer a copy of the opening of its line
  (section 12, `copies`), whoever the money is for; the buyer checks by it that the refund is locked, to the right address and for the full amount.
- **The shop does not keep its rules** — does not answer, does not lock the money, does not take the goods: the buyer makes a claim before the arbiters of the purchase (section 06 §Claim, ADR 0138). The rules are in the shop's signed quote. A purchase without an arbiter gives no such right.
- **The tax** (section 12 §Tax back, ADR 0136): if the purchase was taxed, the sealed `refund` has `tax: { payout, parts }`: the returned sum by the kinds of the goods (`tax` of an item in the sealed goods of the quote), but no more of a kind than was taxed as this kind. The buyer MUST check that the parts add up to the refund and puts the signature of the return into the agreement (`tax_sig`); the shop MUST NOT accept
  the agreement without it. When the return is over, the shop asks the treasury for the tax.

## Return by courier (`commerce/return-courier/v1`, ADR 0159)
- **Rules** in the shop's quote: `returns.courier { max, pickup_ms, carry_ms, inspect_ms }` — the most the shop pays for the carriage, when the courier must have come, how long it may carry, how long the shop inspects.
- **Request for the quote** — as for a return, with `by: "courier"`; the reply also has the parcel, the arbiters of the shop and the rules. The buyer's agent asks the carriers that take the parcel to the shop (`to_shop: true`)
  and takes one within `max`. The roles are `buyer`, `seller`, `carrier` and an arbiter common to all three (section 06): without one there is no such return.
- **The plan** — the shop pays:

  | No. | To | When |
  |---|---|---|
  | 0 | the buyer | the goods are with the shop, and it has signed `accepted` or not disputed within `inspect_ms`; or they were not carried within `carry_ms`; or by the ruling |
  | 1 | the carrier | the goods are with the shop, likewise; or by the ruling. Cancelled if not carried in time |
  | 2 | the arbiter | from deposits, by the ruling |

  Everything goes back to the shop if the goods are not given to the courier by `pickup_ms`.
- **Handovers** are meetings: the buyer's `handed_back` with the carrier, the carrier's `delivered` with the shop. The buyer MUST NOT give the goods away until the refund is locked for the full amount.
- Counting of returns, whom the money goes to and the tax are as in a return at the counter.

## Exchange (`commerce/exchange/v1`, ADR 0159)
- **Rules**: `returns.exchange_ms` — how long the shop may take to give the other goods after it has taken these. Without it there is no exchange.
- **Request**: `items: [{ sku, quantity, for }]` — `for` for every item: another variant of the same product, at the same price and of the same kind for the tax. The shop MUST refuse anything else and MUST reserve the
  goods. The sealed `refund` has `swap: [{ sku, quantity, title }]`; its amount is the shop's pledge.
- **The plan**: the shop locks the pledge. `handed_back` (the buyer, with the shop), then `exchanged` (the shop, with the buyer), both by a meeting: the pledge returns to the shop. Taken back but not given within
  `exchange_ms` — the pledge goes to the buyer. Not brought by `bring_ms` — it returns to the shop.
- The other goods take the place of the former ones in the purchase: later returns are counted with them.

## Customs (profile `customs/v0`)
- **Invoice.** When selling abroad, the shop issues the buyer an invoice — the document `commerce.invoice` (section 09),
  whose holder is the buyer. Fields: `seller`, `origin`, `order` (the deal), `items [{ code, hs, qty, value }]`, `total`.
  The buyer collects it with the message `commerce.invoice { agreement }`.
- **Customs** is a state body of the destination country: an organization passport with `customs` = the country. The
  tariff is law and is open in the quote: a duty-free threshold per parcel, rates by HS code prefix, a default rate.
- **Declaration** — the customs quote `{ invoice }` with a presentation of the whole invoice. Customs checks the
  seller's signature, the holder and the sum of the lines. The agent MUST recompute the duty by the tariff itself.
- Below the threshold the release is issued at once, in the quote (sealed for the buyer). Otherwise there is an
  agreement `importer`/`customs`, the duty is in escrow; customs issues the release on the network event (`cleared`,
  `about` — the digest of the release). If it has not issued the release by the deadline or has refused, the duty goes
  back.
- **Release** — the document `customs.release { invoice, order, country, duty }` in the buyer's name. The buyer shows it
  to the shop (`commerce.release { agreement, presentation }`). The shop MUST check that it is signed by the customs of
  the country it ships to, for this invoice and this deal. Without a release the shop MUST NOT hand goods over across
  the border.
- The duty is paid before dispatch, so the parcel crosses the border without delay. In such a deal the handover period
  `handover_ms` must include customs clearance.

## Deferred
- Exchange by courier, exchange with a price difference. A defect after the return period is a claim (section 06 §Claim).
