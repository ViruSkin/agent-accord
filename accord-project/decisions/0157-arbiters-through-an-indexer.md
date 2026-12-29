# 0157. Arbiters are found through an indexer

- Status: accepted
- Date: 2026-12-29
- Extends: [0005](0005-indexer-schemas.md), [0122](0122-arbiter-drawn-after-dispute.md)

## Context
A person's arbiters came from the journals of the accreditors they trust. The journal says who may judge, but not what they judge, at what tariff and in which languages.

## Decision
1. **An arbiter publishes a listing** (`arbiter.listing`): currency and tariff, the spheres it judges, languages, country, the usual time for an answer.
2. **One common schema** `arbiters` for every indexer that takes such listings: an arbiter is a role of the core, not of a sphere.
3. **An indexer only finds.** The agent keeps only those accredited by the person's own accreditors, and takes the address from the accreditation, not from the indexer.

## Consequences
- No indexer can put its own arbiter into a deal, and leaving somebody out changes nothing for those who already have a list.
- A search narrows the list, but the list should stay longer than one: a lot of one is no draw.

## Rejected
- A rating of arbiters by the indexer: it would decide who judges.
