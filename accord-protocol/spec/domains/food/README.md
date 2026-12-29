# Profile `food` — restaurant food with delivery (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0038-domain-food.md`. Implementation: `accord-node/examples/food/` (kitchen, courier),
`accord-agent/examples/food/` (buyer), `accord-indexer/examples/meals-indexer/` (catalog),
`accord-verifier/examples/food-registry/` (registry of kitchens and couriers).

New for the core — a **composite order** with atomicity by confirmation (section 04).

## Roles
| Role | Who | Acts through |
|---|---|---|
| `buyer` | Buyer: a person | Agent |
| `kitchen_1`…`kitchen_3` | Kitchens: a restaurant, a café, a dark kitchen | The kitchen's node |
| `courier` | Courier: a person or a service | The courier's node |
| `arbiter` | Optional: the seat of an arbiter common to all sides (section 06), drawn after a dispute | The arbiter's node |

## Passports
- **Kitchen** — an organization passport; the **food license** is the claim `food_license`. The buyer's agent MUST
  check it by the passport in the quote and not order from a kitchen without a license.
- **Courier** — a passport of a person or an organization.

## Catalog (indexer schema `meals`)
- `meals.kitchen` — name, cuisine (`thai`, `japanese`, `italian`, `indian`, `burgers`, `vegan`, `desserts`, `coffee`),
  place.
- `meals.dish` (key — `code`): name, kitchen, price, vegetarian or not, the kitchen's place.
- `meals.courier` — place, radius, price per trip.

## Scenario
1. **Quotes**: from each kitchen — `{ items: [{ code, qty }] }` (item prices and the total are sealed for the buyer and
   the kitchen, cooking time `cook_ms`, passport); from the courier — `{ pickups }` (the price is sealed).
2. **Agreement** — one for all: roles `buyer`, `kitchen_k`, `courier`; periods
   `timing { accept_ms, ready_ms, deliver_ms }` from the lock; the kitchens' addresses go to the courier; the delivery
   address is sealed only for the courier. A kitchen refuses if it cannot cook in time
   (`ready_ms − accept_ms < cook_ms`), the courier if it cannot deliver in time.
3. **Payment** is locked at once: a line for each kitchen and for the courier.
4. **Confirmation**: each party checks its line and submits the fact `accepted`. When all have confirmed, the kitchens
   start cooking — on the network event.
5. **Bag** `{ part, kitchen, items, seal, at }`: the courier collects it with the message `food.bag` and submits
   `picked_k` (`about` — the hash of the bag).
6. **Delivery** — the fact `delivered_k` with the buyer's meeting proof over the near channel over this bag.
   The buyer's agent MUST confirm only the bag of its own kitchen with the items ordered from that kitchen.

## Payment (plan `food/v0`)
- **To kitchen k** — when its bag is delivered, or when the courier has picked it up and the delivery period has passed
  (from then on the bag is the courier's concern). Cancelled if the bag is not picked up by `ready_ms`.
- **To the courier** — when at least one bag is delivered; cancelled if nothing is delivered by `deliver_ms`.
- **Everything back** — if not all have confirmed by `accept_ms`.
- With an arbiter — see "Dispute".
- Up to 3 kitchens: the payer locks the payouts in one transaction — up to 4 lines, one of them for the courier.

## Dispute (ADR 0158)
- Kitchens and couriers MAY give `arbiters`, `arbiter_fee_cap` and `claim_ms` in their quotes: whom they agree to and how long they wait for objections (30 minutes by default). If the buyer and all the others have
  arbiters in common, the order has the role `arbiter`; `timing.claim_ms` MUST NOT be longer than anybody's `claim_ms`. Otherwise the plan is the one above.
- **Payment.** Kitchen k and the courier are paid at the buyer's fact `received` (the whole order), `received_k` (one bag) or `carried` (the courier), or `claim_ms` after the delivery if there is no dispute. A bag picked up and not
  delivered is paid to the kitchen `claim_ms` after the delivery period.
- **Deposits.** Each side deposits the arbiter's fee; the kitchens and the courier before `accepted`.
- **The buyer's fact `disputed`** stops the payouts that are still open; then as in section 06. The buyer SHOULD first confirm those they have nothing against: they get their money and are out of the dispute.
- **The ruling** gives amounts by the fields `kitchen_k`, `courier`, `late_fee`; what is not assigned returns to the one who locked it. `forfeit` — whose deposit pays the arbiter.

## Late delivery discount
- The courier MAY give a late delivery discount: the amount `late_fee` in its quote, sealed for the buyer and the courier.
- The buyer MAY set a promised time `timing.promise_ms` (from the lock). The courier MUST refuse if
  `promise_ms − ready_ms` is less than its travel time or the time is later than `deliver_ms`. Without `late_fee` it
  does not accept a promised time.
- The plan then has a line from the courier's deposit to the buyer (after the lines of the kitchens and the courier).
  The courier makes the deposit before its `accepted`. The buyer's agent sees the line and checks the amount.
- It triggers at `promise_ms`: the courier has picked something up but delivered nothing. It is cancelled if a bag is
  delivered in time, if the order did not take place, or if the courier has picked nothing up by `ready_ms` (the
  kitchens did not hand it over — the courier is not at fault).
- The food is still delivered: payment to the courier and the kitchens proceeds as usual.

## Tips
- A tip is a voluntary transfer from the buyer to the courier's address from the agreement (`pay_to.courier`), after
  delivery. The message `food.tip { agreement, amount }` tells the courier which order it is for. It does not affect the
  plan or the lines.

## Deferred
- The courier's guarantee for a lost bag: now the courier only loses its own payment.
- Promo codes, a courier drawn by lot from several on shift, tips to the kitchen.
