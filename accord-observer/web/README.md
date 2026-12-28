# The observer screen

The world through the eyes of its inhabitants. Every participant has their own interface, like a real app; what
the agents did inside (signed messages, escrow, seals) opens on a click.

| Address | Who | What is visible |
|---|---|---|
| `/` | — | all people, shops and carriers; choose whose eyes to look through |
| `/buyer/<id>` | buyer | a shopping app: what the assistant is looking for right now, orders on the way and past ones, the wallet, the delivery address |
| `/buyer/<id>/orders/<order>` | | an order: goods, delivery, where the money is (escrow, payouts, refund), protection (arbiter, insurance), **how the assistant placed the order** (search, shops' answers, eight delivery prices, signatures), the review |
| `/shop/<id>` | shop | the seller's dashboard: orders by stage, payouts, money in escrow, rating, catalog (journal records), locations |
| `/shop/<id>/orders/<order>` | | a packing slip: what, from which location, who carries it; the buyer's address is sealed — the shop does not see it |
| `/courier/<id>` | carrier | jobs: to pick up, on the way, delivered, problems; addresses are opened with the carrier's own key |
| `/courier/<id>/jobs/<order>` | | from where, to where (recipient, phone), the parcel, the payment |
| `/network` | nobody in the world | behind the scenes: all signed messages, all orders, balances, agents |

Every order has a "What the agents did" section: the signed messages that this particular participant sent or
received. Sealed content opens only with this participant's key: the courier sees the
address, the shop sees ciphertext.

The model (`src/lib/store.ts`) is built from the hub's stream, once per event: orders, the buyer's
path (search → quotes → signatures → payment), balances, catalogs, reviews. The browser keeps
recent history: the latest orders and messages.

## Running
The easiest way is `bun run sim` in `accord-sim` (the hub, the world, the bots and the screen at once). Separately:
```
bun install
bun --bun run dev          # http://localhost:3000 — open it by the link the hub prints (…/#hub=<address with a token>)
```
