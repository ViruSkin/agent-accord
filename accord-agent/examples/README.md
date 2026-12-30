# Examples for the agent

## Query templates — [queries/](queries/)

Queries to the goods indexer from the example `accord-indexer/examples/goods-indexer`. The schema
is given by name (`"schema": "goods"`), and the agent itself substitutes its id at each
indexer.

| File | What it searches for |
|---|---|
| `warm-bulbs-near.json` | bulbs with warm light (2700 K) within 15 km, results by variant |
| `paint-large.json` | interior paint from 2 l and no more than ₽1600 — both conditions on the same variant |
| `text-hose.json` | text search for "hose" |

```bash
bun run cli search --data data/me --query examples/queries/paint-large.json
```

The templates are what the agent's "brain" (AI) will build from a person's request in the future.

## Purchase with delivery — [commerce/buy.ts](commerce/buy.ts)

An end-to-end scenario of the `commerce/v1` profile:
1. search by template at all indexers (by variant); the choice is the cheapest variant;
2. the shop's quote: current price, availability, reservation, dispatch location. Prices are sealed
   to the buyer and the shop;
3. search for carriers near the dispatch location that serve the buyer's **zone**,
   quotes; the choice is the cheapest;
4. the arbiter is drawn by lot from the common ones whose fee does not exceed any party's cap;
5. the agreement: buyer — shop — carrier — arbiter. To each party its own part:
   the shop sees the goods, the carrier sees the delivery price and the exact address from
   [commerce/order.json](commerce/order.json). The indexer sees nothing;
6. a payment plan without amounts ([commerce/plan.ts](commerce/plan.ts)) and locking the funds from
   the shielded wallet in the shielded escrow of the Accord Network. After that the buyer confirms `received`
   or opens `disputed`.

Choosing "the cheapest" is a stub. In a real agent the "brain" chooses together with the person.

```bash
bun examples/commerce/buy.ts --data data/me --chain <network did>=http://127.0.0.1:7600 --chain-id accord-local \
  --arbiter <did>=http://127.0.0.1:7800 --query examples/queries/paint-large.json --quantity 1
bun run cli fact <id> received --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local
```

## Purchases of an enterprise — [supply/buyer.ts](supply/buyer.ts)

Profile `supply/v0` (ADR 0167): `Procurement.open` announces a tender, `sign` concludes the contract with the winner of a place, `sample` and `approve`, then
`order`, `receive` (the meeting at the gate) and `accept` for each batch; `dispute`, `finish`.

## Works under contract — [works/order.ts](works/order.ts)

Profile `works/v0` (ADR 0036), payment by stages per spec 05 §Stages:
1. the contractor's estimate: stages with a price and a deadline, the contractor's passport — the agent checks the permit (electrical, gas);
2. the arbiter is drawn by lot from the common ones; payment for all stages is locked at once, one line per stage;
3. a stage is accepted only if the contractor's act is the one submitted to the network and the result files match the act;
4. stopping the work cancels the stages not yet delivered; a dispute gets one arbiter ruling for all unpaid stages.

## Renting a home — [lease/lease.ts](lease/lease.ts)

Profile `lease/v0` (ADR 0037), recurring payments per spec 05:
1. the quote: the right to let is a title document signed by the property registry, for this landlord and this home;
2. the contract: the first month and the deposit in escrow, the arbiter drawn by lot; the check-in and move-out acts are signed by a meeting for the act;
3. the agent pays each following month itself, by a one-shot trigger on the payment day, and only the price from the contract; the person can
   turn automatic payment off (`stopAutopay`);
4. the agent signs the move-out act only if the debt matches its payments and the person has accepted the damage.

## Food with delivery — [food/order.ts](food/order.ts)

Profile `food/v0` (ADR 0038), a composite order per spec 04:
1. quotes from the kitchens (the food license is checked by passport) and the courier;
2. one agreement for all, with a payment line for each party; only the courier sees the address;
3. if not everyone confirms by the deadline, all the money comes back; after confirmation, the part that fell through is refunded;
4. a bag is handed over by a meeting for the bag of its own kitchen with the ordered items.

## Cancellation and return — [commerce/returns.ts](commerce/returns.ts)

Order cancellation before handover (`cancel`), purchase return under the shop's rules: the shop locks the sum, the phone
calls a meeting with the terminal at the counter, and the shop's signature goes into the buyer's `handed_back` fact (ADR 0041).

## Government services — [gov/apply.ts](gov/apply.ts)

Profile `gov/v0` (ADR 0039):
1. the service quote: a passport of the right kind of agency, the fee as in the catalog;
2. the application: the passport and documents of other agencies, only the required fields, sealed to the agency;
3. the agent collects the document itself and checks it against the digest in the network; revocation of own documents is learned by event;
4. the checker (`checkPresented`): signatures, the agency, revocation in the network at the moment of presentation.

## Hiring — [hire/candidate.ts](hire/candidate.ts)

Profile `hire/v0` (ADR 0040):
1. documents come as copy batches to one-time keys; when they run out, the agent asks for new ones;
2. an application to each employer: a separate copy, a separate application key, only the required fields, a holder proof for that key;
3. the job offer and the contract: the person links the application key to themselves and shows the passport only when hired.
