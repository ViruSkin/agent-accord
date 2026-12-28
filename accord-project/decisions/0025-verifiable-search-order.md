# 0025. Verifiable order of the indexer's results

- Status: accepted
- Date: 2026-11-28
- Extends: [0005](0005-indexer-schemas.md), section 03 of the specification

## Context
The agent verified that every result row matches the query, but the order was a "hint". An indexer could return all
matches and still decide who is on the first page: raise whoever paid, push a competitor down to the tenth. Formally
everything is shown, in practice it is hidden: the agent and the person look at the first rows. This is how search grows
into the platform intermediary the project is moving away from.

## Decision
1. **The query sets the order.** `sort` is up to three keys: a filterable field (a number, money in a given
   currency, a date, a string, an enumeration, an attribute) ascending or descending, or the distance to the search area.
   Without `sort` the order is by distance when there is a search area, otherwise there are no keys.
2. **Total order.** Ties are resolved by the record id, then the variant number; rows without a value go
   last; strings are compared by character codes. A query over the same records has exactly one correct
   result — at any indexer.
3. **The key is in the row, the agent recomputes it.** The indexer puts the key values into `key` of each row and
   signs. The agent recomputes the key from the signed record and checks that the rows are in strict
   order, that the distance agrees with the author's records and that the pages join: the next one starts at the
   previous one's `next_offset` and strictly after its last row.
4. **Omission proof.** A record matches the query and by the order belongs inside the page, but is missing: the signed
   response plus a receipt for the record's admission earlier than the response's `at` is proof of concealment. It is
   assembled by whoever was hidden, or by anyone who has the record (`omissionProof` in the core).
5. **Relevance is an extension.** The agent cannot verify "the best match" by meaning or by photo;
   such a result remains a hint, not a proof. The choice is still made by the person's
   agent.

## Consequences
- One indexer's results can be compared with another's row by row, not only by composition.
- A place in the results cannot be sold unnoticed. Advertising remains possible only openly — as a separate
  record that the agent sees as advertising.
- An omission **beyond** the page (a record after the last row that the indexer supposedly did not
  read to) is still proved only through completeness: receipts and comparison of indexers.
- The response format changes: `key` is mandatory in every row (03 v0.2).

## Rejected
- Order at the indexer's discretion — turns it into an intermediary that sells attention.
- A cursor by key instead of `offset` — checking that pages join gives the same, and everyone already has `offset`.
- A commitment to the whole snapshot (a Merkle tree by sort key) — stronger but heavier; stays in
  "later" (03 §Indexer honesty, item 6).
