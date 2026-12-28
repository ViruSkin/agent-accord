# Works indexer (example)

The `works` schema (ADR 0036, profile `works/v0`): the contractor's profile (`works.contractor`) and kinds of works
(`works.service`, key — `code`, the contractor's own service code) with a "from" price, place and travel radius; remote work is `remote: true`.
Tradespeople who come to the home are searched by `near`, remote contractors by `remote`. The estimate and stage prices are only in the contractor's quote.
