# 0071. Paging through results by cursor only

- Status: accepted
- Date: 2026-12-13
- Extends: [0025](0025-verifiable-search-order.md), [0070](0070-revision-1-0.md)

## Context
Revision 0070 added the `after` cursor to search: the next page starts strictly after the last row of the previous one,
and the cursor is part of the signed `query_hash`. The row number `offset` remained alongside it. With a row number, a
row at a page seam can be dropped unnoticed: a page "from the third row" commits the indexer to nothing but its own
order. The cursor functions lived in the indexer while the agent paged by `offset`, so the check the cursor was
introduced for did not work on the agent's side.

There are no protocol releases yet, so there is nobody to keep `offset` compatibility for.

## Decision
- The search request no longer has `offset`. Paging is possible only with the `after { key, id, variants }` cursor, the
  last row of the previous page. `after` is not allowed in a query subscription.
- The response has `more: true | false` instead of `offset` and `next_offset`: whether there are matches after the last
  row.
- The core provides `nextPageQuery`, `seamErrors` (the seam check: the same query, the cursor is exactly the last row of
  the previous page, each response is signed for its own query) and `omissionProof`, which takes the cursor into
  account. `pageOrderErrors` and the indexer's separate `cursorOmissionProof` were removed.
- The agent pages by cursor and checks every seam; it keeps the signed response of every page as proof.

## Consequences
- A row dropped at a seam is provable: it matches the query, stands after the signed cursor and before the last row of
  the page.
- Jumping straight to the tenth page is impossible, only in order. The agent does not need it anyway: it needs all the
  results.
- The `search.json` test vectors were regenerated.
