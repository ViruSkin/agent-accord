# Example: a currency exchange indexer (schema `exchange`)

Profile `exchange/v0` (`accord-protocol/spec/domains/exchange`, ADR 0087).

- `exchange.desk` — the exchanger's profile: name, description.
- `exchange.pair` (key — `pair`, for example `EUR-THB`): what the exchanger takes (`give`), what it gives (`get`), the limits
  on the client's amount `min`, `max` in minor units of the client's currency.

The catalog has no rate: it changes more often than is worth writing to the journal, and is found only in the quote, with an expiry.
The indexer does not check the exchange license: the client's agent checks it by the passport in the quote.
