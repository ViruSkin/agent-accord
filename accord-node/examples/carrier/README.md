# Example: the carrier "Example Delivery"

A node built on the `accord-node` framework. City couriers: the service zone is a 40 km circle,
the tariff is a base fee plus a price per kilometre, express delivery costs twice as much per kilometre.

- [carrier.json](carrier.json) — the profile (`commerce.carrier` by the `goods` schema), details
  for the organization passport, which parts of the address the courier needs.
- [carrier-service.ts](carrier-service.ts):
  - **quote** for a request `{ from, to, service? }`: `from` — the shop's ship-from location,
    `to` — the buyer's **zone** (an approximate point, not the address). Refused if the point is outside the zone.
    The price is sealed for the buyer and the carrier itself; the deal key and the payout address are open;
  - **acceptance** — only if the payment plan follows the profile `commerce/v1`, the price and the ship-from location
    match the quote, and the address is sealed for this carrier and has everything needed.
    Only the carrier sees the address; it does not see the order amount;
  - **before picking up** the carrier checks the opening of its escrow line; with an arbiter
    it makes a guarantee deposit equal to the arbiter's fee.

```bash
bun run cli init --data data/carrier --public-url http://127.0.0.1:7500
# organization passport — same as for the shop (see ../shop/README.md)
bun run cli schemas --data data/carrier --indexer <did>=http://127.0.0.1:7300
bun examples/carrier/publish-card.ts --data data/carrier --indexer <did>
bun run cli register --data data/carrier --indexer <did> --disclose organization,legal_name
bun run cli chain --data data/carrier --url http://127.0.0.1:7600 --id accord-local
bun examples/carrier/carrier-service.ts --data data/carrier --port 7500 \
  --chain <network did>=http://127.0.0.1:7600 --chain-id accord-local --accreditor <did>=http://127.0.0.1:7100
# fulfillment: bun run cli fact <id> picked_up --data data/carrier
# hand-to-hand delivery is a meeting with the buyer's phone over the near channel (Node.meet, ADR 0026) from the courier's
# device at the door: without it there is no payout on timeout; it is not available from the command line
```
