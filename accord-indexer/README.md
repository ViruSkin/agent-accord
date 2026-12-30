# accord-indexer — the Accord indexer framework

An indexer is a database that agents query to search. It keeps **copies** of participants'
public records. The source of truth is the owners' journals.

This is a framework: the `Indexer` class, a service and a command line. Particular indexers are
in [examples/](examples/). Specification: `accord-protocol/spec/03-indexer.md`.

## What it can do (step 1: registration)

- **Schemas.** An indexer publishes its schemas in its own journal (`accord.schema`).
  A schema's identifier is the id of that record.
- **Registration.** A node sends `indexer.register`: its address and a passport with disclosed
  claims. The indexer checks the passport against the journals of trusted accreditors and
  verifiers: the passport kind, the required claims, revocations.
- **Fetching the journal.** The indexer fetches the node's journal itself (`accord.log.get`), verifies
  the chain from the head it already knows and takes the public records that match its schemas.
  It does not take unsuitable records and says so in the receipt.
- **Receipt.** Every registration and synchronization gets a signed receipt
  (`indexer.receipt`): up to which record the journal has been read and what was accepted.
- **Immediate updates.** The indexer is subscribed to every participant's journal. New records
  arrive at the moment of publication, and the receipt goes to the participant over a subscription (`indexer.watch`).
  If the history is replaced, the subscription is closed and the participant is excluded from search. If a record
  type has a key (`key` in the schema), the latest record with that key is in force.

- **Live trust** (`connectTrust`): the indexer is subscribed over WebSocket to the journals of
  trusted accreditors and of the verifiers they accredited. A revocation of a passport or an
  accreditation arrives at once. The participant disappears from search at that very moment and cannot
  synchronize until it registers with a valid passport. There are no periodic
  checks.
- **Removal by court decision** (spec 03, ADR 0062): a warrant from a court listed in `courts` (`--courts` at `init`). The records
  are no longer served or accepted again, and the execution is recorded in the indexer's journal (`indexer.removed`).
- **Search** — see `accord-protocol/spec/03-indexer.md` §Search. The order is set by the query (`sort`), ties are broken by the record id; the sort key is in every row of the signed response, and the agent recomputes it (ADR 0025).

## Messages

| Type | From | Response |
|---|---|---|
| `accord.log.get` | anyone | the indexer's journal (schemas, executed warrants) |
| `indexer.schemas` | anyone | `indexer.schema_list` — the schema records |
| `indexer.register` | a node | `indexer.receipt`. Body: `{ url, credential, disclosures }` |
| `indexer.review` | the author of a review | the copy of the review is accepted (the closure certificate is checked: signatures of more than 2/3 of the validators of a trusted network) |
| `indexer.reviews` | anyone | reviews of a participant |
| `indexer.watch` (WebSocket) | a registered node | its receipts at the moment of issue |
| `indexer.remove` | anyone with a court warrant | `indexer.removed` — the record of execution in the indexer's journal |

## Examples
Each example is a participant of a sphere built on this framework (the second layer); for the spheres see `accord-project/docs/domains.md`.

- [examples/board](examples/board/board-service.ts) — a classifieds board (ADR 0018).
- [examples/bond](examples/bond/bond-desk.ts) — an author's bond to a venue, with complaints through an arbiter (bond/v0).
- [examples/clinic-indexer](examples/clinic-indexer/schema.json) — the schema of a clinic indexer: the clinic's profile and services.
- [examples/events-indexer](examples/events-indexer/schema.json) — the schema of an events indexer: venues and showings.
- [examples/exchange-indexer](examples/exchange-indexer/README.md) — profile `exchange/v0` (`accord-protocol/spec/domains/exchange`, ADR 0087).
- [examples/food-indexer](examples/food-indexer/README.md) — its own `food` schema, stricter than the general `goods`.
- [examples/fund-indexer](examples/fund-indexer/README.md) — profile `fund/v0` (`accord-protocol/spec/domains/fund`, ADR 0089).
- [examples/goods-indexer](examples/goods-indexer/README.md) — a particular indexer on the `accord-indexer` framework.
- [examples/gov-indexer](examples/gov-indexer/README.md) — profile `gov/v0` (`accord-protocol/spec/domains/gov`, ADR 0039).
- [examples/jobs-indexer](examples/jobs-indexer/README.md) — profile `hire/v0` (`accord-protocol/spec/domains/hire`, ADR 0040).
- [examples/lease-indexer](examples/lease-indexer/README.md) — profile `lease/v0` (`accord-protocol/spec/domains/lease`, ADR 0037).
- [examples/meals-indexer](examples/meals-indexer/README.md) — profile `food/v0` (`accord-protocol/spec/domains/food`, ADR 0038).
- [examples/media-indexer](examples/media-indexer/schema.json) — the schema of an indexer of digital services: services with subscriptions and items (films, tracks).
- [examples/news](examples/news/news-service.ts) — a news indexer (ADR 0020).
- [examples/property-indexer](examples/property-indexer/README.md) — the title transfer sphere (ADR 0078, profile `property/v0`).
- [examples/rental-indexer](examples/rental-indexer/README.md) — a catalog of owners (rental companies and private owners).
- [examples/search-pass](examples/search-pass/pass-desk.ts) — taking payment for a search subscription through network escrow (profile search-pass/v0, ADR 0055).
- [examples/stay-indexer](examples/stay-indexer/README.md) — the `stay` schema of hotels (ADR 0077): the host's profile and room types; free rooms are in the quote.
- [examples/stocks-indexer](examples/stocks-indexer/README.md) — the `stocks` schema (ADR 0093): the venue profile `stocks.venue` and securities `stocks.listing` (ISIN, name, currency).
- [examples/taxi-indexer](examples/taxi-indexer/service.ts) — a taxi indexer with live presence of cars over a socket (ADR 0012).
- [examples/telecom-indexer](examples/telecom-indexer/README.md) — profile `telecom/v0` (`accord-protocol/spec/domains/telecom`, ADR 0075).
- [examples/tours-indexer](examples/tours-indexer/README.md) — profile `tours/v0` (`accord-protocol/spec/domains/tours`, ADR 0088).
- [examples/works-indexer](examples/works-indexer/README.md) — the `works` schema (ADR 0036, profile `works/v0`): the contractor's profile (`works.contractor`).
- [examples/supply-indexer](examples/supply-indexer/README.md) — the `supply` schema (ADR 0167, profile `supply/v0`): tenders, answers to questions, awards of public ones, suppliers.

## Running
See [examples/goods-indexer](examples/goods-indexer/README.md) and `bun run cli --help`.

## Taxi indexer
[examples/taxi-indexer](examples/taxi-indexer/taxi-indexer.ts) has no catalog: a car is in search while it holds the connection
(`taxi.presence`). Passengers' ride requests go to free cars nearby, and the cars' responses go to the passenger (the price in them is sealed).
Reviews are kept by the car's anchor (VIN), so a new did does not reset the car's history (ADR 0012).

## Rental indexer
[examples/rental-indexer](examples/rental-indexer/README.md) — the `rental` schema: owners and their vehicles. A participant is an organization or
a person (`require_credential` is a list of passport kinds).

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from the contributors.
