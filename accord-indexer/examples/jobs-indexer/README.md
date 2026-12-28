# Example: a job indexer (schema `jobs`)

Profile `hire/v0` (`accord-protocol/spec/domains/hire`, ADR 0040).

- `jobs.employer` — an employer: name, industry.
- `jobs.vacancy` (key — `code`): position, occupation, salary from, place, remote, employment, open or closed, which documents are needed, which of their fields and values.

Applications do not go through the indexer but straight to the employer, from a one-time key, so the indexer does not see who applied where.

[`job-board.ts`](job-board.ts) makes a job board of it (ADR 0126): anonymous cards of candidates with blind tokens (a few cards per person), a search for registered employers, sealed invitations.
Run: `bun examples/jobs-indexer/job-board.ts --data <folder> --chain <did>=<url> --chain-id <name> --seed <file with 32 secret bytes>`.
