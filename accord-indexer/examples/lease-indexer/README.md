# Example: a home lease indexer (schema `lease`)

Profile `lease/v0` (`accord-protocol/spec/domains/lease`, ADR 0037).

- `lease.landlord` — the landlord's profile: an agency (`company`) or a private owner (`private`).
- `lease.unit` (key — `unit`): kind (`apartment`, `house`, `room`), rooms, area, monthly price (`rent`),
  deposit, place, furnished or not.

The indexer does not check the right to lease out: the tenant's agent checks it by the title document in the quote.
