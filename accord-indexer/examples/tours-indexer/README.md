# Example: a tour indexer (schema `tours`)

Profile `tours/v0` (`accord-protocol/spec/domains/tours`, ADR 0088).

- `tour.guide` — the profile of a guide or travel agency.
- `tour.trip` (key — `code`): title, meeting point, start, duration, price per seat, group thresholds `min` and `max`.

The catalog does not say how many seats are taken: the network knows that (a threshold group), and the guide does not quote beyond `max`.
