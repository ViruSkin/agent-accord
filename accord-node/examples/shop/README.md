# Example: the shop "Example Hardware"

A specific node built on the `accord-node` framework. A home goods shop: two locations (a shop and
a warehouse) and a catalog with all kinds of goods:

| Item | How it is sold | Variants |
|---|---|---|
| E27 bulb | by the piece | color temperature |
| Paint | packed, ml | volume 0.9 and 2.5 l |
| Wood screws | by weight, g, tolerance 5% | coating |
| Hose | by the piece | length |

The data is in [shop.json](shop.json): shop profile, locations, catalog and the organization details
for the passport. Prices are in kopecks (integers only).

## How to run it (everything locally)

You need running `accord-accreditor`, `accord-verifier` (accredited) and `accord-indexer` with
the `goods-indexer` example. Run the commands from the `accord-node` folder:

```bash
bun run cli init --data data/shop --public-url http://127.0.0.1:7400
bun run cli serve --data data/shop --port 7400            # in a separate terminal

# organization passport
jq .organization_claims examples/shop/shop.json > /tmp/claims.json
bun run cli credential-apply --data data/shop --verifier <did>=http://127.0.0.1:7200 --claims /tmp/claims.json
bun run cli credential-wait --data data/shop     # the passport arrives by itself when the verifier's operator approves

# schema and catalog
bun run cli schemas --data data/shop --indexer <did>=http://127.0.0.1:7300
bun examples/shop/publish-catalog.ts --data data/shop --indexer <did>

# registration (the indexer checks the passport and fetches the journal)
bun run cli register --data data/shop --indexer <did> --disclose organization,legal_name

# after changes in shop.json — only publish: the indexer is subscribed to the shop's
# journal and gets changes at once, the receipt arrives by itself
bun examples/shop/publish-catalog.ts --data data/shop --indexer <did>
```

## Deals — [shop-service.ts](shop-service.ts)

The shop's behavior in deals (profile `commerce/v1`):
- **quote** for a request `{ items: [{ product_code, sku, quantity }], ship_from? }`. Prices
  come from the shop's own journal. For goods sold by weight `quantity` is in grams, and
  the amount cap includes the tolerance. The ship-from location is the first one that has enough of everything, counting
  reserves. The **reserve** is held until the quote expires (10 minutes). The contents and prices are sealed for
  the buyer and the shop; the deal key (`deal_key`) and the shielded payout address (`pay_to`) are open;
- **acceptance** — only if the payment plan follows the profile's rules, the goods, amounts and ship-from location
  match the quote and the agreement has a carrier;
- **arbiter** — from those accredited by trusted accreditors (`--accreditor`), drawn by lot among the common ones;
- **pickup** (`--pickup`, in code `fulfillment: ['delivery', 'pickup']`) — for a request `{ items, fulfillment: "pickup", near }`
  the shop chooses the location nearest to the buyer of kind `store` or `pickup` (not a warehouse) that has everything. The agreement has
  no carrier and no address. The shop signs `ready` when the order is packed, and at the counter — `collected` with a meeting
  proof: the terminal calls the buyer's phone over the near channel (`handOut(node, id, link)`, ADR 0026). Not collected in time — a full refund (spec, commerce sphere, "Pickup");
- **cargo insurance** (`--insurer <did>=<url>`) — only with an arbiter; the premium comes from the shop's
  deposit, no more than 3% and 500 ₽. The indemnity is paid by the arbiter's ruling from the insurer's deposit;
- **on the event "payment locked"** the shop checks the opening of its line and, with
  an arbiter, makes the guarantee deposit and pays the insurance premium from its shielded wallet. When
  the insurer deposits the cover, the shop receives the indemnity line — it shows that the cargo is insured;
- after conclusion the sold goods are subtracted from the available stock (in the example's memory);
- fulfillment — by node commands: `bun run cli fact <id> picked --payload '{"amount": …}'`
  (the packed amount goes to the network as a hash), then `fact <id> handed_over`. The shop claims the payout itself.

```bash
bun run cli chain --data data/shop --url http://127.0.0.1:7600 --id accord-local
bun examples/shop/shop-service.ts --data data/shop --port 7400 \
  --chain <network did>=http://127.0.0.1:7600 --chain-id accord-local --accreditor <did>=http://127.0.0.1:7100 \
  [--insurer <did>=http://127.0.0.1:7900]
```
