# Example: a fundraising indexer (schema `fund`)

Profile `fund/v0` (`accord-protocol/spec/domains/fund`, ADR 0089).

- `fund.organizer` — the organizer's profile.
- `fund.campaign` (key — `code`): title, goal, minimum pledge, withdrawal deadline, decision deadline.

The catalog does not say how much has been raised: the network knows that (a group by amount).
