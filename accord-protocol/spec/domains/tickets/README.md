# Sphere "tickets" — profile tickets/v0 (example: a cinema)

ADR 0016. Implementation: `accord-node/examples/cinema/` (organizer), `accord-agent/examples/cinema/` (spectator),
scenarios — `accord-e2e/test/cinema.test.ts`.

## Roles
`buyer`, `organizer`. There is no arbiter in v0.

## Catalog
Schema `events` (`accord-indexer/examples/events-indexer/schema.json`):
- `event.venue` — a venue;
- `event.session` — a session: code, name, kind, venue, hall, start, price, ticket kind (`transferable` or `named`).

## Quote
The request is `{ session, seats | count, holders, person }`:
- `holders` — a one-time holder key for each ticket;
- `person` — a person's passport with `human` and `anchor` from a registry the organizer trusts.

The organizer MUST count tickets for a session by anchor (sold and reserved) and not give more than `per_person`.

The response contains:
- seats;
- the price (sealed for the buyer and the organizer);
- rules `{ transfers, per_person, settle, return_before_ms, return_fee_pct }`;
- plan periods `{ issue_ms, start_ms }`.

## Ticket
A holder document (spec 09) of kind `event.ticket`:
- fields: name, venue, hall, row, seat, start;
- `uses: { count: 1 }`, `transfers` — by the rules;
- signed by the organizer.

The organizer MUST register a transferable ticket in the network (`document.register`) before the fact `issued`.

## Facts
- `organizer`:
  - `issued`;
  - `cancelled`;
  - `return_accepted` (hidden amount `fee` — the amount withheld);
  - `return_refused` (`reason`).
- `buyer`: `return`.

## Payment plan
One payout to the organizer from the buyer's lock:
- `on_issue`: on `issued`;
- `after_start`:
  - at the deadline `start_ms`, if there is `issued` and neither `cancelled` nor `return_accepted`;
  - on `return_accepted` — only `fee`, the rest goes to the buyer;
  - `cancelled` — everything goes to the buyer.

A full refund happens if there is no `issued` by the deadline `issue_ms`.

## Entry
The organizer's turnstile challenges the spectator's phone over the near channel (spec 09 §Entry over the near channel,
ADR 0027); the code is not shown as a picture. The organizer MUST:
1. check the holder proof: the signature, the freshness, `for` is the organizer, `challenge` is its own challenge, the
   round is nearby;
2. check the signer against the holder in the network (for a named ticket, against the document's `holder`);
3. record the document use (`document.use`).

The network will not accept a repeated use.
