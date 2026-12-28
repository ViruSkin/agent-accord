# Example: a job indexer (schema `jobs`)

Profile `hire/v0` (`accord-protocol/spec/domains/hire`, ADR 0040).

- `jobs.employer` — an employer: name, industry.
- `jobs.vacancy` (key — `code`): position, occupation, salary from, place, remote, which documents are needed and which of their fields.

Applications do not go through the indexer but straight to the employer, from a one-time key, so the indexer does not see who applied where.
