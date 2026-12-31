# accord-node — Accord organization node framework

A node is an organization's program (a shop, a carrier…): it keeps the organization's journal and keys,
obtains the organization passport, registers with indexers, answers requests and
fulfills deals in the Accord network (`accord-chain`).

This is a framework: the `Node` class, a service and a command line. Specific nodes are in
[examples/](examples/). Everything specific to a sphere (schemas, catalogs, deal profile) lives only in the examples.

## Registration
- **Journal** in a file, served via `accord.log.get`.
- **Organization passport:** an application to a verifier (`verifier.apply`), the passport arrives by itself
  by subscription (`verifier.watch`) at the moment of approval. The passport and claims are kept by the node (permissions 0600).
- **Indexer schemas:** fetching (`indexer.schemas`), signature and format check,
  local storage.
- **Publishing by a schema:** a record is checked against the schema **before** signing. The node does not
  publish a record that does not fit.
- **Registration** (`indexer.register`): the node's address and the passport with selected
  claims — only those the indexer requires.
- **Updates without requests:** the indexer is subscribed to the node's journal and fetches new records
  at once. Receipts reach the node by subscription (`indexer.watch`). At start the node introduces itself
  again to the indexers where it is registered.
- **Receipt check:** the indexer's signature, the receipt is indeed about us, and the indexer
  sees the same journal head as we do.

- **Without an indexer:** the node shows its passport to anyone who asks (`accord.credential.request`), but
  discloses only the claims from `present_claims` (by default `organization`, `legal_name`), and
  serves the schemas of its records (`accord.schemas.get`). This way an agent checks a node from its own list by itself (ADR 0011).

## Deals
- **Behavior** (`DealBehavior`): a specific node defines how to calculate a quote, when
  to accept and what to do on deal events. The framework signs and stores
  quotes itself, checks offers (whether we issued these quotes, whether they have expired),
  signs the acceptance and stores agreements (`agreement.propose` / `agreement.complete`).
- **A party in the network** (`node.party`, `Party` from `accord-chain`): the node's shielded wallet and
  a one-time key for each deal. The node puts into a quote `deal_key` (the key of its role in
  this deal) and `pay_to` (a shielded payout address). An outsider cannot link the deal key
  to the organization, nor learn from the address how much it was paid.
- **Each party gets its own part.** Sensitive data in a quote (prices, contents, address)
  is sealed for those who need it. The network holds a plan without amounts, escrow lines are hashes.
  The node receives the opening of its line right in the lock operation and **checks it
  before acting**: the shop does not hand over the goods until its line matches.
- **Deposit** (`node.deposit(id, role, currency, lines)`) — from the node's shielded wallet into
  the deal's lines, for example the contractor's guarantee deposit when there is an arbiter.
- **Facts** (`node.fact(id, event, data, role, amounts)`) — a fact signed with the role key,
  sent to the network; amounts in it (for example, "packed for") are only hashes, the openings
  are encrypted for those who need them.
- **Events arrive by themselves.** The node is subscribed to the network: "payment locked — ready
  to pack", "the shop handed over — ready to pick up", "to be paid out" reach
  `behavior.escrow` and `node.onEscrow` at the moment of the block. The node never asks again.
- **The node claims payouts itself:** as soon as the network marks a line "to be paid out" or "to be
  refunded", `Party` claims it into the shielded wallet.
- **Claims** (`node.claims`, ADR 0138): a claim after a closed deal comes from the arbiter; `on` — new and unanswered ones and a reminder before the deadline, `answer(id, { text, deposit })`, `state` — how it ended. Every service prints them (ADR 0140).
- **Tax back** (`node.taxBack`, ADR 0136): a purchase was taxed and its money has been returned — the node asks the treasury for the tax by itself.
- **Arbiters** come from the journals of trusted accreditors (`--accreditor <did>=<url>`,
  `followAccreditedArbiters`): once revoked, an arbiter drops out at once.
- **Cargo insurance** is optional for the shop (`--insurer <did>=<url>`), only with an arbiter.

## Staff
A courier, a cashier, a field technician sign for the organization with the role key of one deal, not with the organization's key
(spec 01 §Organization staff, ADR 0063):
- `node.addStaff(did, name?)`, `node.removeStaff(did)` — a private list of staff devices;
- `node.assign(deal, did, { task })` — the device gets the role key of this deal at once by the `staff.watch` subscription;
  when the deal closes, the assignment is withdrawn by itself (`staff.release`);
- the device: `watchStaffTasks(url, keys, node did)` from the core — assignments, meeting (`requestMeeting`),
  a fact to the network (`sendFact` from accord-chain).

## Power of attorney (ADR 0096)
The node accepts deals where the buyer acts for someone else only if it is told how to check a power of attorney:
`behavior.powers = node.powerCheck(() => trust view, authority?)` — signers' passports by the node's trust view,
revocation by a single request to the network at the moment of the offer; `authority` — whom the node trusts to appoint representatives by
law. `accept` receives `ctx.principals` — for whom the deal is concluded. An example is the subscription service
([examples/media](examples/media/media-service.ts)).

## Reviews
The network signs a closure certificate (more than 2/3 of validators). `node.review(...)` /
`cli review` — a review of a party of a closed deal, written to the node's journal with copies to indexers. The
review holds the certificate, the quote or offer of the reviewed party, and a signature with the author's role
key: this shows a verifying party that the author really was a party to the deal.

## Command line
```bash
bun run cli init --data data/org --public-url http://127.0.0.1:7400
bun run cli chain --data data/org --url http://127.0.0.1:7600 --id accord-local   # connect to the network (remembered)
bun run cli serve --data data/org --port 7400
bun run cli deals --data data/org
bun run cli fact <id> <event> [--payload '<json>'] [--role <role>] --data data/org
bun run cli address https://new.example --data data/org   # we have moved; after a restart the indexers and the arbiters of our deals are told (ADR 0142)
bun run cli claims --data data/org                  # claims against us: state, sum, answer before when; `claim <id>` — one in full
bun run cli claim-answer <id> --text "…" [--deposit] [--node http://127.0.0.1:7400] --data data/org   # through the running service
bun run cli review <id> --role <role> --rating 1..5 --text "…" --data data/org
```
Starting from code: `startServer(node, port, host, { behavior, extra })`.

## Examples
- [examples/shop](examples/shop/README.md) — a home goods shop: catalog, quotes with a reserve. Cancellation before the handover, return of a purchase or a part of it by the
  shop's rules: the shop locks the amount, acceptance at the counter is a meeting with the buyer's phone (`acceptReturnAtCounter`, ADR 0041).
  The node answers the meeting itself (`Node.answerMeeting`).
- [examples/carrier](examples/carrier/README.md) — a carrier: zone, tariffs, address check.
- [examples/commerce.ts](examples/commerce.ts) — the profile `commerce/v1`: payment plan, sealed parts, checks by the parties.
- [examples/rental](examples/rental/owner-service.ts) — an owner renting out vehicles (a rental company or a private person, profile `rental/v0`, ADR 0013):
  a fleet with a passport for each vehicle, date booking, check of the renter's driving license, handover and return acts, damage claim.
- [examples/taxi](examples/taxi/car-service.ts) — a taxi car (profile `taxi/v0`, ADR 0012): presence at the taxi indexer
  over a socket, responses to ride requests (tariff or haggling), a quote with the driver's shift and the car passport, a penalty deposit;
  `car-cli.ts` — "arrived", "boarding" by the passenger's code, "dropped off".
- [examples/works](examples/works/contractor-service.ts) — a contractor (a home repairer or a remote worker, profile `works/v0`,
  ADR 0036): an estimate by stages, work permits in the passport, a guarantee of the arbiter's fee, a stage act with photos or files, delivery,
  stop.
- [examples/supply](examples/supply/supplier.ts) — a supplier (profile `supply/v0`, ADR 0167): hears of tenders by subscription, bids with promises, shows the required claims, a contract with guarantees, a sample,
  batches delivered by a meeting or by a delivery service ([examples/parcel/sender.ts](examples/parcel/sender.ts) — a node sends parcels itself); disputes by itself when the buyer keeps silent.
- [examples/lease](examples/lease/landlord-service.ts) — a landlord letting a home by the month (a private person or an agency, profile `lease/v0`,
  ADR 0037): a title document in the quote, check-in and move-out acts, monthly payments accepted as separate
  deals under the agreement, debt at move-out — from the deposit by the act.
- [examples/food](examples/food/kitchen-service.ts) — a kitchen and a [courier](examples/food/courier-service.ts) (profile `food/v0`,
  ADR 0038): a composite order from several kitchens, confirmation by the fact `accepted`, cooking starts only when everyone has
  confirmed, a bag with a seal, delivery by a meeting with the buyer.
- [examples/gov](examples/gov/agency-service.ts) — an agency (profile `gov/v0`, ADR 0039): certificates, extracts, permits;
  the state fee in escrow with a statutory term, checks of other agencies' documents and their revocation, issue, refusal, revocation —
  what was issued on the basis of a revoked document is revoked after it on a network event.
- [examples/hire](examples/hire/) — an issuer (a university, a licensing board) and an employer (profile `hire/v0`, ADR 0040):
  documents as a batch of copies to one-time keys, an application from a one-time key, a shortlist, an offer only to the author of the
  application, a contract with the person's passport, license revocation as an event.

Specification: `accord-protocol/spec/02`, `03`, `04`, `05`, `09`, profile `commerce`. Shared code — `accord-core`, the network — `accord-chain`.
- [examples/cinema](examples/cinema/cinema-service.ts) — a cinema (profile tickets/v0, ADR 0016).
- [examples/clinic](examples/clinic/clinic-service.ts) — a clinic issues documents to patients — health card records (prescription, allergy, visit).
- [examples/customs](examples/customs/customs-service.ts) — a customs node (ADR 0048, profile customs/v0): the declaration is the shop's invoice, the duty is paid before release.
- [examples/exchange](examples/exchange/exchanger-service.ts) — a currency exchanger (profile exchange/v0, ADR 0087).
- [examples/lender](examples/lender/lender-service.ts) — a lender: a loan against collateral with scheduled repayment (profile credit/v0, ADR 0101).
- [examples/utility](examples/utility/supplier-service.ts) — a utility supplier: a bill by the reading signed by the utility meter and by the regulated tariff; a final act with the debt taken from the deposit (profile utility/v0, ADR 0103).
- [examples/repair](examples/repair/workshop-service.ts) — a workshop or a dry cleaner: a deposit for the item's value, an estimate within the limit, acts under a meeting (profile repair/v0, ADR 0108).
- [examples/parking](examples/parking/parking-service.ts) — parking: spaces, gate marks, a bill by the tariff from the quote (profile parking/v0, ADR 0109).
- [examples/travel](examples/travel/carrier-service.ts) — travel: a carrier with compensation deposited in advance and a [station](examples/travel/station.ts) that posts departures and arrivals for everybody (profile travel/v0, ADR 0112).
- [examples/parcel](examples/parcel/holder-service.ts) — parcels: a holder on the way — a courier, a sorting line, a parcel locker (profile parcel/v0, ADR 0113).
- [examples/transit](examples/transit/network-service.ts) — city transport: tokens of the day, bills, shares of the operators, and a [gate](examples/transit/gate.ts) (profile transit/v0, ADR 0114).
- [examples/hire/recruiting.ts](examples/hire/recruiting.ts) — an employer at a job board: a search among anonymous cards, invitations (hire/v0, ADR 0126).
- [examples/payroll](examples/payroll/employer-payroll.ts) — wages: contracts, the pay locked at the start of a period, shares, leave, notice (profile payroll/v0, ADR 0123).
- [examples/benefits](examples/benefits/agency-service.ts) — state payments by a document, in money or in shares, and a public total (profile benefits/v0, ADR 0124).
- [examples/appointment](examples/appointment/salon-service.ts) — a salon: free times, bookings, moves, a replaced master (profile appointment/v0, ADR 0125).
- [examples/savings](examples/savings/savings-service.ts) — a bank with deposits and a guarantee fund (profile savings/v0, ADR 0171).
- [examples/childcare](examples/childcare/carer-service.ts) — a nursery or a nanny (profile care/v0, ADR 0172).

`Reserve` (`src/promises.ts`) — the reserve behind promises of whoever owes to many people at once (spec 12, ADR 0169): the stake, the statements in time, a proof for each holder.

An organization's people buy and sell in its name: `grantPower(did, { profiles, roles }, { ttlMs })`, `powersGranted()`, `revokePower(id)` (spec 04, ADR 0128).
- [examples/fund](examples/fund/organizer-service.ts) — a fundraising campaign organizer (profile fund/v0, ADR 0089).
- [examples/media](examples/media/media-service.ts) — a digital service with subscriptions and purchases (profile media/v0, ADR 0017).
- [examples/news](examples/news/newsroom.ts) — a news source on an organization's node (ADR 0020).
- [examples/pharmacy](examples/pharmacy/pharmacy-service.ts) — a pharmacy: a commerce shop (commerce/v1) that sells some of its items only by prescription.
- [examples/property](examples/property/) — transfer of title (profile property/v0, ADR 0078–0085): seller, title registry, lender bank.
- [examples/stay](examples/stay/host-service.ts) — a hotel host's node (ADR 0077, profile stay/v0).
- [examples/stocks](examples/stocks/venue-service.ts) — a securities trading venue (profile stocks/v0, ADR 0093).
- [examples/telecom](examples/telecom/operator-service.ts) — a telecom operator's node (ADR 0075, profile telecom/v0).
- [examples/tours](examples/tours/guide-service.ts) — a guide or a tour company (profile tours/v0, ADR 0088).

## License
[Apache 2.0](LICENSE): free to use, change and deploy, including in commercial and government
systems; the license includes a patent grant from contributors.
