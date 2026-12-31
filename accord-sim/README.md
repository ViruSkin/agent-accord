# accord-sim — a generated Accord world

A world that resembles the real one: shops of different kinds with dozens of listings, carriers with different
capabilities, two indexers, the whole infrastructure of trust and money, and buyers. It is for demonstrations
and for the observer (`accord-observer`, "god mode").

The participants are the real code of the neighbouring repositories. They talk over HTTP and WebSocket, as on a
local network.

## What is generated (`src/spec.ts`, `src/catalog/`, `src/phuket.ts`)
Generation is seeded: the same `--seed` gives the same world. The world's data is in English (to show to the community), prices are in baht (THB, in satang).

**The place is Phuket.**
- **Real:**
  - areas (Phuket Town, Patong, Kata, Karon, Rawai, Chalong, Kathu, Cherng Talay, Thalang…);
  - streets and postal codes;
  - addresses in the Thai format: `89/12 Moo 4, Chao Fah West Road, Chalong, Mueang Phuket, Phuket 83130`.
- **Invented:** the shops, the carriers, people, prices, stock and all events. Goods of well-known brands are sold there only by name, as in any shop.

| Who | What |
|---|---|
| Corner 24 (5 locations, 24 hours) | drinks, snacks, Mama, CP ready meals (frozen), Meiji milk, bread, eggs. Delivery within 4 hours (Gecko Express or Cool Bag Riders) |
| Coral Hyper (2 locations) | groceries: fruit and vegetables by weight, meat and prawns (chilled), rice, sauces, oil; small appliances (rice cooker, kettle, fan, microwave) |
| Bulk Barn (2 locations) | wholesale: cola by the case, water by the pack, Mama in 30s, a tray of eggs, rice 15 kg, oil 5 l, meat and fish by weight |
| Baan & Build (2 locations and a warehouse) | TOA and Beger paints (gallon and bucket × colour), Philips light bulbs, fasteners by weight, hoses, Bosch and Makita tools, Hitachi, Samsung, Sharp, Philips, Electrolux appliances, furniture and textiles |
| Monsoon | trainers (EU sizes × colour) and clothing (S–XXL × colour) |
| Papaya Tech (2 locations) | iPhone, Galaxy, Redmi, OPPO (storage × colour), MacBook, ASUS, Lenovo, Acer, iPad, AirPods, JBL, Sony, Logitech |
| Delivery | Gecko Express, Cool Bag Riders (chilled and frozen), Longtail Parcel, Hornbill Express, Lotus Post, Island Post, Gibbon Express, Big Load (large items, up to 1 t). Each has its own rates, weight and size limits and fragile handling; the buyer takes the cheapest suitable one, so different parcels leave with different carriers |
| Infrastructure | an accreditor, a verifier, a storage with the journals of the shops and carriers, three authorities that open a deal only together and under a warrant (`src/authorities.ts`), the Accord network (its own validator), a ฿ issuing bank with a reserve (Andaman Bank, `accord-issuer`): every participant has an account in baht, and money is minted from the account into the wallet at the moment of payment (ADR 0102), 2 arbiters with a stake (Andaman, Siam Trade), an insurer (Andaman Cargo Insurance, insures orders from ฿5,000) |
| A household | a person with their own gateway, a refrigerator that buys everyday food by itself and asks about delicacies, a car that parks and has itself repaired (`src/household.ts`, ADR 0110); the workshop Pit Lane and the Andaman Mall parking |
| Other spheres | taxi (three cars), ready meals (two kitchens and a courier), a salon, rental of scooters and cars (two companies), a cinema, two hotels, a clinic with a health insurer, parcels through a courier and a parcel locker, flights and coaches with their stations, repairs at home, city transport, films and music, electricity, second hand, homes for months, mobile, state offices, group trips, raising money, vehicles with their registration, loans, currency exchange, a share market, wages, payments from the state, tenders of an enterprise, jobs, a pharmacy, a common house, a family, two newsrooms, an insurer with an assessor, a savings bank with a guarantee fund, a nursery; each has its own registry, indexer and person (`src/spheres/`) |
| Buyers | 12: Thais and foreigners living on the island; an address in an area; ฿30,000 – 150,000 in a bank account, the wallet is empty |

## Visitors (`src/visitors.ts`)
With `--public-port` and `--visit-port 7951` anybody may take part, on the page `/try`: an agent for half an hour (a person's gateway with a passport, an address in
the city and play money), a search by words, a confirmation, the courier at the door, "everything is fine" or a dispute. The visitor's own AI connects to the same
agent by MCP (`/visit/mcp`, the key is on the page) and cannot confirm anything. There are limits: visitors at a time, new ones an hour in all and from one address, purchases
of one visitor. Nothing a visitor writes is shown to others, and their agent takes no addresses from outside.

## Adding a sphere (`src/spheres/`)
A sphere is one file and a line in `src/spheres/index.ts`. The file exports a function that gets the world (`Site`: a registry, an indexer, a service, a person with money) and
returns `story()` — one story from a wish to the money paid out. The spheres take turns, one story at a time, so their number does not add to the load. The world itself knows nothing about them.
Check it with `bun test test/spheres.test.ts`.

## Life of the world: the director and the bots (`src/director.ts`)

**Buyer bots** have different needs: groceries (including "no milk, no gluten" through the grocery
indexer), clothing in the right size, shoes, gadgets, kitchen and large appliances, furniture, home repairs.
They look through the results, take what they like (not necessarily the cheapest) and make a deal.

**Shops, couriers and arbiters** react to events of the Accord network and to cases immediately, by subscription, with a
human-like pause:
- the shop hands the order over to the courier;
- the courier delivers it;
- the arbiter resolves the dispute.

The pauses set the pace of the story; they are not timer-based state checks.

**Stories** — every purchase has its own:

| Story | How it goes |
|---|---|
| happy (60%) | received, payouts, a 4–5★ review |
| silent (12%) | the buyer is silent — the payout happens by itself when the time after "delivered" with a meeting at the door runs out (a one-shot trigger of the network) |
| wrong_item (10%) | the wrong item arrived — a dispute with a deposit; the arbiter gives the shop nothing. Without an arbiter (a cheap purchase) — a settlement |
| lost (8%) | the courier lost an expensive parcel — a dispute; the buyer gets everything back, the shop gets an indemnity from the insurer |
| settlement (10%) | the packaging is damaged — a settlement: 70% to the shop, signed by all three |

Also:
- after 25 purchases the accreditor revokes the second arbiter's accreditation for bias and seizes its stake;
- when a bot runs out of money, it gets a "salary" into its bank account;
- pace: each buyer makes a purchase every minute or minute and a half (`--speed` makes it faster).

## Running
```
bun install
bun run generate              # out/world.json and a summary of shops and delivery
bun run world                 # bring the world up in one process (Ctrl+C to stop)
bun run sim                   # everything at once: the observer hub, the world, the bots, the screen → the link it prints
                              # PIDs of the world and the screen are in .pids/sim.pids; to stop: Ctrl+C or kill <world PID>
bun run sim -- --speed 3      # faster; --no-web — without the screen; --duration 60 — stop after a minute
bun test                      # generation is deterministic, all catalogs pass the schemas; purchases of different categories
```

## On a server, for anybody to see
`deploy/accord-demo.service` is a service of an ordinary user: `bun run build` in `accord-observer/web`, copy the file to `~/.config/systemd/user/`, then
`systemctl --user enable --now accord-demo` (and `loginctl enable-linger` once, so that it lives without a login).
- `--public-port 7960` — the screen and a light stream for anybody, reading only, on this machine; a tunnel or a proxy leads to it. If the proxy is on another machine: `--public-host <address in the private network>`. Nothing is recorded.
- `--calm 8` — pauses between purchases are 8 times longer, about one purchase a minute in all: two weak cores are enough. The stories keep their pace.
- `--duration 21600` — a new world every six hours. `kill -USR2 <PID>` writes to the log what the memory is taken by.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government systems; the license includes a
patent grant from contributors.
