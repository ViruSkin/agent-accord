# Search subscription — profile search-pass/v0

ADR 0055, spec 03 §Search subscription. Payment for a period of search at an indexer through the network's escrow.
Implementation: agent — `accord-agent/examples/search-pass/`, indexer —
`accord-indexer/examples/search-pass/pass-desk.ts`.

## Roles
`subscriber` (pays), `indexer`. `subscriber` SHOULD be held by the `holder` key and paid for from the one-time
wallet of the same key (spec 03 §Search subscription, ADR 0066); the indexer does not require the payer's passport.

## The indexer's quote
Request: `{ plan, holder, after? }` — the tariff id, the one-time key of the pass holder, extend back to back from this
time. Terms: `{ plan, holder, after, deal_key, pay_to }` — the whole tariff (the price is open: tariffs are public).

## Plan
- payer `subscriber`; payout 0 — `indexer`, released by the indexer's fact `issued`.
- Full refund: the 10-minute deadline has passed and there is no `issued`.

## Fulfillment
The indexer sees in the network a lock for the amount of the tariff → issues a pass to `holder` → the fact `issued`
(payout to the indexer). On the event `issued` the agent collects the pass with the request `indexer.pass` signed by the
`holder` key.

## Deferred
- Renewal by consent "not more than X" (as with media/v0 subscriptions).
