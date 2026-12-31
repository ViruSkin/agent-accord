# accord-e2e — Accord end-to-end scenarios

The main integration test: **the real code of all repositories**, with participants talking over
HTTP. The repositories must be side by side (`../accord-core`, `../accord-accreditor`,
`../accord-verifier`, `../accord-indexer`, `../accord-node`, `../accord-agent`, `../accord-chain`,
`../accord-arbiter`, `../accord-insurer`, `../accord-gateway`).
Code is imported from them directly, so the latest version is always used.

New here? Start with the [getting started guide](../accord-project/docs/getting-started.md): your own shop, agent and
service (`examples/start/`) in the network of `bun run demo`.

## What is brought up (`src/world.ts`)

| Participant | Source |
|---|---|
| Accreditor (in the role of the state) | `accord-accreditor` |
| Verifier accredited by it | `accord-verifier` |
| Accord network: one validator, an issuer of ¤RUB and the verifier of its reserve | `accord-chain` |
| Arbiters (2% and 10% tariffs), accredited by a stake in the network | `accord-arbiter` |
| Cargo insurer | `accord-insurer` |
| Gateway for AI agents (MCP, A2A) | `accord-gateway` |
| Two goods indexers | `accord-indexer` + `examples/goods-indexer` |
| Shop — at both indexers | `accord-node/examples/shop` |
| Second shop — another city, cheaper, only at the first indexer | the same, with changed data |
| Delivery service | `accord-node/examples/carrier` |
| Buyer's agent with a person's passport and ¤RUB in a shielded wallet | `accord-agent` |

All organizations get passports from the verifier and register with the indexers.

## Scenarios (`test/`)

1. **Passports and registration.** The indexers have accepted the participants, the buyer has a person's passport.
2. **Search everywhere.** Responses are verified. The comparison shows that the second indexer doesn't know the second shop.
3. **Purchase** (`commerce.test.ts`):
   - the parties learn about the lock and each other's facts at once, through a subscription to the network. Nobody polls;
   - each party sees only its own part. Goods by weight: the picked amount goes to the network as a hash, the parties claim their payouts themselves, the money adds up to the kopeck;
   - the buyer stays silent after "delivered" → payout exactly at the deadline;
   - dispute → no automatic payout, the money waits;
   - the shop did not hand over the order in time → full refund.
4. **Arbiter:**
   - an expensive arbiter is filtered out by the parties' caps before the draw; without a dispute the guarantee deposits are returned;
   - dispute: the parties' deposits → evidence → a ruling with hidden amounts; the loser pays the arbiter;
   - no common arbiter → a deal without an arbiter, the dispute is closed by a settlement;
   - the buyer's cap is below the fee of every common arbiter → a deal without an arbiter;
   - the shop requires an arbiter but there is no common one → no purchase.
5. **Cargo insurance:** the premium comes from the shop's deposit, the buyer pays the same; the cargo is lost —
   the buyer gets everything back, the shop gets an indemnity from the insurer's deposit; the insurer does not accept
   an indemnity without a ruling by an independent party.
6. **Reviews and reputation:** a closure certificate signed by the validators, reviews of the shop and the
   delivery, reputation is computed by the agent, forgeries are not accepted; the reviews show in whose favor
   the arbiter rules.
7. **Accreditation of arbiters:** all parties have the same list from the accreditor's journal; a stake in
   the network below the minimum — the application is not accepted; revocation for bias — the arbiter drops out for everyone
   at once, the stake is seized by a network transaction in favor of the accreditor.
8. **Refusals:** not enough goods; the buyer is outside the delivery zone; an untrusted network; a payment
   plan that breaks the profile rules; not enough money — the agreement exists, the payment is not locked.
9. **Catalog update:** the indexer gets the new price by itself, the receipt arrives at the shop.
10. **Own node list:** a buyer without a single indexer adds shops and delivery themselves;
    without a trusted accreditor a node can't be added; a whole purchase through their own list; a new price
    arrives by subscription; a revoked passport — the shop drops off the list at once.
11. **Passport revocation:** the shop disappears from search; the verifier's public journal has only the passport number.
12. **Parcel** (`parcel.test.ts`): weight, volume and fragility in quotes; the parcel can't be swapped.
13. **Gateway** (`gateway.test.ts`, `a2a.test.ts`): without a key or with a revoked one — 401; a purchase,
   "received", a dispute and a review through the AI — only after the person's confirmation; events arrive by themselves.

14. **Other scenarios** — one file per sphere or core mechanism:
    - `ap2-device.test.ts` — AP2 mandates from a user credential (spec 14 §Mandates from a user credential, ADR 0069)
    - `audit.test.ts` — audit by warrant (spec 11, ADR 0023)
    - `gateway.test.ts` also has a return and a claim through the AI (ADR 0139)
    - `claim.test.ts` — a claim after a closed deal: answered with a deposit, left without an answer, what the reputation shows (ADR 0138)
    - `tax.test.ts` — tax in deal: the tax authority's rate, withholding at payout, tax to the treasury, found by its wallet itself; kinds of tax, a purchase in a shop, a warrant, the tax of a returned purchase (ADR 0099, 0134–0136)
    - `vote.test.ts` — secret ballot: residents' votes, a repeat vote is rejected, the result at the moment of the deadline (ADR 0100)
    - `board.test.ts` — the "classifieds board" sphere (board/v0, ADR 0018), including a sale under a power of attorney (ADR 0098)
    - `cinema.test.ts` — the "cinema" sphere (tickets/v0, ADR 0016)
    - `clinic.test.ts` — the "clinic visit" sphere (clinic/v0, ADR 0015)
    - `exchange.test.ts` — the "currency exchange" sphere (ADR 0087, profile exchange/v0)
    - `bank.test.ts` — payment from an issuer account (ADR 0102): a purchase with an empty wallet, the bank issues what is missing at the moment of the lock; the shop cashes out its revenue to the account; not enough in the account — no payment; the gateway for AI — set the bank, top up, cash out with the person's confirmation
    - `credit.test.ts` — the "secured loan" sphere (ADR 0101, profile credit/v0): repayment on schedule, seizure of the collateral when overdue
    - `utility.test.ts` — the "utilities" sphere (ADR 0103, profile utility/v0): the tariff and the meter verification come only from the regulator and the laboratory, payment by meter, a new tariff, verification expired — the standard rate, termination with the debt taken from the deposit
    - `repair.test.ts` — the "repairs and dry cleaning" sphere (ADR 0108, profile repair/v0): consent and refusal after inspection, not collected, an inflated amount — a dispute, not returned — the item's value goes to the customer
    - `parking.test.ts` — the "parking" sphere (ADR 0109, profile parking/v0): a bill by tariff, no-show, cheating with the mark and the amount, exit without confirmation, overstaying
    - `travel.test.ts` — the "travel" sphere (ADR 0112, profile travel/v0): a connection between carriers, lateness and compensation, cancellation, no-show, denied boarding, silent stations
    - `parcel.test.ts` — the "parcels" sphere (ADR 0113, profile parcel/v0): a courier and a locker, a loss, a broken seal, a return, a parcel nobody collected
    - `transit.test.ts` — the "city transport" sphere (ADR 0114, profile transit/v0): a daily maximum across two operators, a token used twice, a marked key, an inflated bill
    - `payroll.test.ts` — the "wages" sphere (ADR 0123, profile payroll/v0): several people at once, tax, shares, leave, severance, an employer without money, a dispute
    - `benefits.test.ts` — the "state payments" sphere (ADR 0124, profile benefits/v0): money and shares, a second account, a revoked document, a pretend agency
    - `appointment.test.ts` — the "booking a master" sphere (ADR 0125, profile appointment/v0): free times, a move, a replaced master, a no-show, a dispute
    - `insurance.test.ts` — the "insurance" sphere (ADR 0170, 0169, profile insurance/v0): a late train is paid by itself, damage by an assessor's document, no room in the reserve, a dispute, money from the reserve
    - `savings.test.ts` — the "savings" sphere (ADR 0171, profile savings/v0): interest at the term, an early withdrawal, a bank that is gone and the guarantee fund
    - `childcare.test.ts` — the "nursery and nanny" sphere (ADR 0172, profile care/v0): a hand-over by a power of attorney, a revoked one, payment by the days, an inflated bill
    - `food.test.ts` — the "food delivery" sphere (ADR 0038, profile food/v0)
    - `fund.test.ts` — the "fundraising" sphere (ADR 0089, profile fund/v0)
    - `gov.test.ts` — the "government services" sphere (ADR 0039, profile gov/v0)
    - `health.test.ts` — the "pharmacy and health card" sphere (ADR 0014)
    - `hire.test.ts` — the "hiring" sphere (ADR 0040, profile hire/v0)
    - `jobs.test.ts` — the job board (ADR 0126, profile hire/v0): an anonymous card with a genuine license, an invitation, a contract, new vacancies at once, the same through the gateway
    - `keys.test.ts` — key rotation (spec 01 §Key rotation, ADR 0022)
    - `lease.test.ts` — the "home lease" sphere (ADR 0037, profile lease/v0)
    - `device.test.ts` — device agents: a purchase while the owner is offline, a question that waits for the owner, the limit, revocation, meeting the courier, a dispute, a repair order, parking (ADR 0110)
    - `device-spheres.test.ts` — device agents in other spheres: restaurant food at the door, a track bought by a player
    - `purse.test.ts` — a joint purse between agents (ADR 0127): votes of a member who was offline, leaving with a share, a late refund, a restart
    - `will.test.ts` — a will (ADR 0133): made through the gateway, a mistaken record stopped by the person, the heirs receive everything by themselves
    - `family.test.ts` — a family (ADR 0127): common money, a child's request, a refund to the purse, a common refrigerator, confirmations in the gateway
    - `enterprise.test.ts` — an enterprise (ADR 0128): purchases in its name, signatures, a new buyer, another limit, dismissal
    - `budget.test.ts` — budgets (ADR 0129): a department's part every period, the rest goes back, a manager offline, the end, a project of a family
    - `house.test.ts` — a common house (ADR 0130): dues by shares, a rejected and an adopted motion, the money only to the chosen contractor, a stage of the works, a flat sold and the money moved out of sight, a late refund (ADR 0131)
    - `media.test.ts` — the "digital subscriptions" sphere (media/v0, ADR 0017)
    - `news.test.ts` — the "news" sphere (news/v0, ADR 0020)
    - `power.test.ts` — power of attorney: a purchase for the principal, a foreign sphere, revocation in the network, payment from the principal's funds, through the AI gateway (ADR 0096, 0097)
    - `property.test.ts` — the "transfer of title" sphere (ADR 0078, profile property/v0)
    - `rental.test.ts` — the "rental" sphere (ADR 0013, profile rental/v0)
    - `search-pass.test.ts` — search subscription (spec 03 §Search subscription, ADR 0055, 0066)
    - `spheres.test.ts` — spheres in the gateway
    - `stay.test.ts` — the "hotels" sphere (ADR 0077, profile stay/v0)
    - `stocks.test.ts` — the "securities" sphere (ADR 0091–0094)
    - `storage.test.ts` — storage (spec 13, ADR 0032)
    - `taxi.test.ts` — the "taxi" sphere (ADR 0012, profile taxi/v0)
    - `telecom.test.ts` — the "telecom" sphere (ADR 0075, profile telecom/v0)
    - `tours.test.ts` — the "group tours" sphere (ADR 0088, profile tours/v0)
    - `works.test.ts` — the "contract works" sphere (ADR 0036, profile works/v0)
    - `appeal.test.ts` — an appeal of a ruling (ADR 0164)
    - `arbiters.test.ts` — arbiters found through an indexer (ADR 0157)
    - `food-dispute.test.ts` — a dispute about a food order (ADR 0158)
    - `principal.test.ts` — the principal acts in an open deal made for them (ADR 0152)
    - `return-ways.test.ts` — a return by courier, an exchange (ADR 0159)
    - `stake.test.ts` — a stake taken by judges (ADR 0165)
    - `supply.test.ts` — purchases between enterprises and public procurement (ADR 0167, profile supply/v0)
    - `supply-rules.test.ts` — rules of tenders (ADR 0168): one owner, questions, low prices, experience, items, a commission, joint purchases, tender control

```bash
bun install
bun test        # payment time limits are shortened; zero-knowledge proofs are built for real
```

## Local network: each participant is its own process

```bash
bun run local           # first time: creates the data and goes through the whole setup
bun run local --fresh   # start with clean data
```

Each participant is started **by its own command line from its own repository**, as real
organizations would do it: the accreditor, verifier, Accord network node, arbiter, insurer, indexer, shop,
delivery service, gateway. The first run goes through the whole setup with their own commands:
- accreditation of the verifier;
- passports of the shop and the delivery service;
- catalog publication and registration;
- the issuer's reserve attestation and issue of ¤RUB to shielded wallets with `accord-chain` commands;
- the arbiter's stake in the network and its accreditation;
- the buyer's identity in the gateway, their zone and address, 10,000 ₽ in a shielded wallet.

The taxi (ADR 0012) is in the same network: a taxi registry and a medical station, a taxi indexer, two cars with drivers
on shift (the medical check and the shift are redone at every start). The gateway supports taxis (`taxi_order`, `taxi_book`,
`taxi_report`). Boarding is a meeting of devices over the near channel (ADR 0026), consent is given on your confirmation
page; it is not available from the command line. The driver marks the ride with
`accord-node/examples/taxi/car-cli.ts` (`arrived`, `dropped`). To check a ride across processes:
`bun src/try-taxi.ts` with the network up.

Bike and car rental (ADR 0013) is there too: a vehicle registry, a rental indexer, the rental company Phuket Wheels (a scooter,
a car) and the private owner Somchai (a scooter). The gateway supports rentals (`rental_prepare`, `rental_act`, `rental_report`);
the person signs the handover and return acts on their page. The owner draws up the acts with
`accord-node/examples/rental/owner-cli.ts` (`act-handover`, `act-return`); the handover and return themselves — a meeting of
devices over the near channel under a signed act (ADR 0026) — are not done by the command line. To check a rental across processes:
`bun src/try-rental.ts` (up to signing the handover act).

After that, the link for the AI agent and your personal confirmation link are printed.
Process PIDs are in `.pids/local.pids`, logs in `local-data/logs`. Ctrl+C
stops everything. The next run brings up the same network with the same data.

## Try it by hand (everything in one process)

```bash
bun run demo    # the world on ports 7100–7800, data in ./data; prints commands to try
```

The world's issuer is a bank (port 7800, ADR 0102): the buyer, the person behind the gateway, the shops and the delivery
service have accounts. When the wallet is short of money, the bank issues the missing amount at the moment the payment is locked
and debits the account; the wallet of the AI agent behind the gateway is empty, it pays only from the person's
account. To move the wallet's remainder to the account, use the agent's `cash-out` (the command is printed). The demonstration
prints account movements at the moment of change. The accounts live in process memory: after a restart
they are opened anew.

The demonstration uses the normal payment time limits (3 days to confirm, 2 days to hand over
for delivery), so an order has to be brought to payout with `fact` commands — they are printed.
It is a long-running foreground process; stop it with Ctrl+C.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from contributors.
