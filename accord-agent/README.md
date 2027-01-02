# accord-agent — Accord framework for a person's agent

An agent is an AI that represents a person. This repository is a **framework**: everything the
agent needs to work with the Accord Network. The "brain" (the AI that understands the person's request,
builds queries and makes choices) is plugged in on top of it. Examples are in
[examples/](examples/README.md).

## What it can do (step 2: search)

- **The person's passport** from a verifier: an application (`verifier.apply`), and the passport arrives by itself
  through a subscription (`verifier.watch`).
- **Indexers:** adding them, fetching and verifying their schemas.
- **Query template**: the schema is given by name. The agent substitutes each indexer's schema id
  and checks the query against the schema before sending it.
- **Search with response verification** (`indexer.search`). The agent does not take the indexer's word for it and checks:
  - the indexer's signature, and that the response is to exactly this query;
  - the signature of every shop record;
  - that every record **really matches** the query, including variants;
  - that the author is really within the search area, by the author's own signed locations.

  If the indexer slipped in something extra, the response is rejected.
- **All pages** of results and **search at all indexers at once** with merged results.
- **Comparing indexers** with the same schema: what one showed and another did not. This signals
  incompleteness or outdated copies.
- **Evidence:** signed indexer responses are saved in `data/evidence/`.

## Own node list (without an indexer)
A shop or a carrier the person already knows is kept by the agent in its **own node list** (ADR 0011):
- `agent.setBankAccount({ did, url })` — the person's account at an issuing bank (ADR 0102): whatever the wallet lacks for
  any lock or deposit, the bank issues from the account at the moment of the operation; `agent.cashOut(amount, currency)` —
  cash out to the account (`accord-issuer`);
- `agent.addAccreditor(did, url)` — the person's trusted accreditors: the agent verifies passports against them;
- `agent.nodes.add(url)` — the organization passport on request (`accord.credential.request`), schemas
  (`accord.schemas.get`), the whole journal; after that, a subscription to the node's journal;
- the agent is also subscribed to the journals of accreditors and their verifiers: when a passport is revoked, the node drops off
  at once (`nodes.onDropped`), and new records of the node arrive by themselves (`nodes.onChange`);
- `searchEverywhere` also searches the own list, with the same matching used to verify indexer
  responses. A complete purchase with delivery is possible without a single indexer.

## Rental
[examples/rental](examples/rental/rent.ts) — renting a motorbike or a car (profile `rental/v0`, ADR 0013): a quote with a check of the
vehicle's passport, an arbiters' lot, a booking with a deposit, acts signed by a meeting over the near channel for a verified act (the agent recalculates the charge and the surcharge itself), a dispute.

## Taxi
[examples/taxi](examples/taxi/ride.ts) — a ride (profile `taxi/v0`, ADR 0012): a ride request to a taxi indexer, car responses as a stream,
a check of the car's passport and the driver's shift, a booking with a no-show deposit, boarding over the near channel, the car's reputation by its anchor.
[examples/taxi/driver.ts](examples/taxi/driver.ts) — the driver: a permit from the taxi registry, a medical check, a signed shift for a car.

## Deals (step 3)

- **Quotes** directly from nodes (`node.quote.request`): the agent checks that the quote comes from
  this node and was issued to us. Sensitive parts of the quote are sealed to the agent and the node.
- **Agreement** (`agent.deals.propose`): the agent draws up an offer with roles,
  terms and quotes, sends it to the parties and collects acceptances. If everyone accepted, it
  announces the conclusion; if anyone refused, there is no agreement.
- **To each party its own part** (`seal` from `accord-core`): parts of the terms are encrypted only for
  the roles that need them. For example, the goods are for the shop, the delivery price and address for the
  carrier, and the carrier does not see the order total.
- **Accord Network** (`agent.connectChain`, `Party` from `accord-chain`): the person's shielded wallet and
  a one-time key for each deal (`agent.dealKey`, `agent.payTo`). Operations in the network
  do not reveal who the buyer is, or whom and how much they paid.
- **Payment and fulfillment:**
  - `deals.fund(id, lines)` — lock the payment in shielded escrow; the line openings go to
    the recipients in the same operation;
  - `deals.fact(id, 'received')` — confirm receipt (or `disputed`);
  - `deals.deposit(id, lines, role)` — a deposit, for example in a dispute;
  - `fileClaim(agent, { deal, role, amount, statement, url })` — a claim after a deal is closed (ADR 0138), `pursueClaim` — go on after a failure.
  - `agent.claims` — claims against the person (ADR 0141): `on`, `list`, `state`, `answer(id, { text, deposit })`; the same as at an organization's node.
- **Changes arrive by themselves** (`deals.watch`, on the command line `watch`): facts from the
  shop and the courier ("handed over", "delivered"), lines "to be paid out" and "to be refunded", at the
  moment of the block. The agent collects a refund into the wallet itself. The buyer sees at once that the
  confirmation period has started.
- An example of a complete purchase with payment: [examples/commerce/buy.ts](examples/commerce/buy.ts).

## Power of attorney (ADR 0096)
A deal on another person's behalf: a parent for a child, a son for his mother at her request.
- `agent.grantPower(representative, { profiles, roles }, { ttlMs })` — the principal issues a power of attorney with their passport;
  `agent.revokePower(id)` — revocation by a network operation; all parties see it at the next check;
- `agent.acceptPower(document)` — the representative accepts it into their documents; `agent.actingFor(principal, profile,
  role)` — the `principals` field for the offer (`deals.propose({ …, principals })`);
- **allowance** (ADR 0097): the principal — `openAllowance(representative's key, { amount, currency })` and
  `closeAllowance(id)` (the remainder comes back); with `{ power }` the allowance closes by itself as soon as the power of attorney is revoked (a network event; after a restart, a one-time check); the representative — `allowanceKey(ref)`, `acceptAllowance(id, ref)`,
  `payFromAllowance(id, deal, lines)` instead of locking their own money, `allowanceLeft(id)`;
- `grantPowerKit` — a power of attorney with the principal's payout address and one-time holder keys for purchases on their behalf;
  the representative has `acceptPower(kit)`, `principalPayTo`, `takeHolderFor`, `powersHeld`, `allowancesHeld`; the principal has `allowancesOpened`;
- secret ballot (ADR 0100): `enrollPassport`, `openBallot`, `vote`, `ballot`, `onBallotClosed`;
- `powerCheck()` — checking other parties' powers of attorney (the agent's trust view, revocation in the network); an example is selling the
  principal's item on a classifieds board (`postListing(…, { for })`, the money goes to their address);
- example: buying a subscription for the principal, including from their allowance (`purchaseFor` in [examples/media](examples/media/media.ts)).

**Joint purse** (ADR 0127, spec 01 §Joint purse) — `agent.purses` ([src/purse.ts](src/purse.ts)): `propose(charter)`, `put`, `pay`, `invite`, `leave`, `remove`, `change`, `view`,
`motion` / `motions` (an assembly deciding by shares, ADR 0130), `budgetFrom` / `endBudget` / `withdrawBudget` (a part for a department or a trip, ADR 0129); questions of the
other members — `onQuestion` / `answer`. Serve `purses.handlers()` and call `purses.online(url)`. A sphere pays from a purse with `agent.payer({ purse, title, principal? })`, a common device
gets `openAllowance(…, { purse })`.

**Will** (ADR 0133, spec 01 §Will) — `agent.will` ([src/will.ts](src/will.ts)): `make`, `withdraw`, `state`, `alive` (only on the person's word). Serve `will.handlers()`: the address for whoever wants to send money or name an heir.

## Reviews and reputation
- **The agent's journal** (`log.jsonl`) holds the person's reviews.
- **Closure certificate** — signatures of more than 2/3 of the network's validators; the agent gets it from a network node.
- `agent.review({ agreement, role, rating, text })` — a review to the journal and copies to indexers.
  The review contains the certificate, the quote of the review's subject and a signature by the agent's role key in this deal.
- `agent.reputation(did, trustedChains)` — reputation calculated by the agent from the reviews of
  all indexers; only certificates of trusted networks are accepted (`{ chain, validators }`).

## Examples
Each example is a sphere participant on this framework (the second layer); the spheres are in `accord-project/docs/domains.md`.

- [examples/board](examples/board/board.ts) — a classifieds board at a person's agent (board/v0, ADR 0018).
- [examples/bond](examples/bond/bond.ts) — an author's bond to a venue (bond/v0).
- [examples/cinema](examples/cinema/profile.ts) — profile tickets/v0 (accord-protocol/spec/domains/tickets): tickets for screenings and events.
- [examples/clinic](examples/clinic/profile.ts) — profile clinic/v0 (accord-protocol/spec/domains/clinic): a clinic appointment.
- [examples/commerce](examples/commerce/buy.ts) — a purchase with delivery or pickup (profile commerce/v1).
- [examples/customs](examples/customs/profile.ts) — the customs profile for an international purchase (ADR 0048): the shop's invoice is a document, the duty follows the tariff of the destination country.
- [examples/exchange](examples/exchange/exchange.ts) — currency exchange at the client's agent (profile exchange/v0, ADR 0087): pairs are in the catalog, the rate is in the exchanger's quote.
- [examples/credit](examples/credit/credit.ts) — a secured loan at the borrower's agent (profile credit/v0, ADR 0101): installments by a one-shot trigger before the due date.
- [examples/utility](examples/utility/utility.ts) — utilities at the subscriber's agent (profile utility/v0, ADR 0103): the reading from the meter, own calculation of the bill by the regulated tariff, payment by a one-shot trigger at the end of the period, the person is told at once when the meter verification expires.
- [examples/repair](examples/repair/repair.ts) — repair of belongings at the client's agent (profile repair/v0, ADR 0108): the item is handed over only against the workshop's deposit, a decision on the estimate, a check of the sum on the "ready" event and a dispute if it is overcharged.
- [examples/parking](examples/parking/park.ts) — parking at the driver's agent (profile parking/v0, ADR 0109): own calculation of the bill before confirming the exit, a warning about the deadline, a dispute if the bill is wrong.
- [examples/travel](examples/travel/travel.ts) — flights, trains, coaches at the passenger's agent (profile travel/v0, ADR 0112): a journey on several carriers, checking the stations, booking another trip after a missed connection.
- [examples/parcel](examples/parcel/parcel.ts) — parcels at the sender's and the recipient's agents (profile parcel/v0, ADR 0113): a way of several legs, acts, tracking by hand-overs, a dispute.
- [examples/transit](examples/transit/ride.ts) — city transport at the passenger's agent (profile transit/v0, ADR 0114): the day's tokens, a ride, closing the day and checking the bill by itself.
- [examples/hire/jobs.ts](examples/hire/jobs.ts) — looking for work: vacancies as they appear, an anonymous card, invitations (hire/v0, ADR 0126).
- [examples/payroll](examples/payroll/wages.ts) — wages at the worker's agent (profile payroll/v0, ADR 0123): comes for the pay of each period, recomputes it, sees it locked; a part in shares.
- [examples/benefits](examples/benefits/benefits.ts) — state payments at the person's agent (profile benefits/v0, ADR 0124): checks the agency before showing a document.
- [examples/family](examples/family/family.ts) — a family's charter for a joint purse (ADR 0127): daily spending, larger sums together, children's pocket money.
- [examples/enterprise](examples/enterprise/enterprise.ts) — an enterprise (ADR 0128): limits of buyers, signatures, hiring, dismissal, budgets of departments (ADR 0129).
- [examples/house](examples/house/house.ts) — a common house (ADR 0130): owners' shares, small expenses of the board, a work chosen by the assembly, a flat sold, dues.
- [examples/appointment](examples/appointment/booking.ts) — booking a master (profile appointment/v0, ADR 0125): free times, a booking, a move, a dispute.
- [examples/insurance](examples/insurance/insurance.ts) — insurance (profile insurance/v0, ADR 0170): the reserve before buying, a posted fact claimed by itself, a claim with an assessor's document.
- [examples/savings](examples/savings/savings.ts) — a deposit in a bank (profile savings/v0, ADR 0171): both reserves, the money back by itself.
- [examples/childcare](examples/childcare/childcare.ts) — a nursery or a nanny (profile care/v0, ADR 0172): who may take the child, every hand-over at once, the bill by the days.
- [examples/food](examples/food/order.ts) — a food order at the buyer's agent (profile food/v0, ADR 0038): kitchen quotes (the food license is checked by passport).
- [examples/fund](examples/fund/pledge.ts) — a pledge to a campaign at the backer's agent (profile fund/v0, ADR 0089): a pledge with a hidden amount, the award is a hidden move into a pooled deal.
- [examples/gov](examples/gov/apply.ts) — government services at the applicant's agent (profile gov/v0, ADR 0039).
- [examples/hire](examples/hire/candidate.ts) — hiring at a person's agent (profile hire/v0, ADR 0040): diplomas and licenses as copy batches to one-time keys.
- [examples/lease](examples/lease/lease.ts) — renting a home at the tenant's agent (profile lease/v0, ADR 0037).
- [examples/media](examples/media/media.ts) — subscriptions and purchases at a person's agent (profile media/v0, ADR 0017).
- [examples/news](examples/news/news.ts) — news for a person's agent (ADR 0020).
- [examples/property](examples/property/buy.ts) — transfer of title at the buyer's agent (profile property/v0, ADR 0078).
- [examples/queries](examples/queries/paint-large.json) — ready-made search queries (JSON) for the agent's command line.
- [examples/rental](examples/rental/profile.ts) — profile rental/v0 (accord-protocol/spec/domains/rental).
- [examples/search-pass](examples/search-pass/profile.ts) — profile search-pass/v0: paying for a search subscription at an indexer through network escrow (spec 03 §Search subscription).
- [examples/stay](examples/stay/profile.ts) — profile stay/v0 (accord-protocol/spec/domains/stay, ADR 0077): hotels, stays by the night.
- [examples/stocks](examples/stocks/invest.ts) — an investor at a person's agent (profile stocks/v0, ADR 0093).
- [examples/storage](examples/storage/contract.ts) — a storage contract at the owner's agent (storage/v0, ADR 0058).
- [examples/taxi](examples/taxi/driver.ts) — a taxi driver with their own agent: a passport with a permit from the taxi registry, a pre-shift medical check, a shift for a car.
- [examples/telecom](examples/telecom/profile.ts) — profile telecom/v0 (accord-protocol/spec/domains/telecom, ADR 0075): telecom, a mobile operator (eSIM only).
- [examples/tours](examples/tours/profile.ts) — profile tours/v0 (accord-protocol/spec/domains/tours): group excursions and tours with a participant threshold.
- [examples/works](examples/works/order.ts) — a client ordering works (ADR 0036, profile works/v0).
- [examples/supply](examples/supply/buyer.ts) — a buyer of an enterprise or an agency (ADR 0167, profile supply/v0): a tender with requirements and points, contracts with the winners, a sample, batches; questions, items, a commission, joint purchases, subcontractors (ADR 0168). [Tender control](examples/enterprise/tender-control.ts) — an agent that lets an enterprise's large money go only to winners.

## Running

```bash
bun install
bun run cli init --data data/me
bun run cli indexer-add --data data/me <did>=http://127.0.0.1:7300
bun run cli search --data data/me --query examples/queries/warm-bulbs-near.json
bun run cli accreditor-add --data data/me <did>=http://127.0.0.1:7100
bun run cli node-add --data data/me http://127.0.0.1:7400      # a shop into the own list
bun run cli nodes --data data/me
bun run cli watch --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local
bun run cli fact <id> received --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local
bun run cli bank-set --data data/me <did>=http://127.0.0.1:7800                 # own bank: payment from the account (ADR 0102)
bun run cli bank-fund 50000 --currency RUB --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local   # from the account to the wallet
bun run cli cash-out 50000 --currency RUB --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local    # from the wallet to the account
bun run cli pay <did>=<url> 5000 --currency RUB --light --copy <storage did>=<url> --data data/me --chain … --chain-id …   # a phone: a light wallet with a copy in a storage (ADR 0180)
bun run cli restore --light --copy <storage did>=<url> --data data/new --chain … --chain-id …                              # a new device with only the key file
bun test
```

Specification: `accord-protocol/spec/03-indexer.md` §Search. Shared code is in `accord-core`, the network in `accord-chain`.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from contributors.
