# Example: a government services indexer (schema `gov`)

Profile `gov/v0` (`accord-protocol/spec/domains/gov`, ADR 0039).

- `gov.agency` — an agency: name, kind (`business`, `fire`, `health`…), region.
- `gov.service` (key — `code`): service, agency, state fee, statutory term (days), which documents to present, region.

The indexer does not decide whether an agency is genuine: the applicant's agent checks the agency's passport in the quote.
