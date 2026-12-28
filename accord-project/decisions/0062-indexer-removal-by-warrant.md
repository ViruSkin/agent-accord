# 0062. Removal at the indexer: by the same court warrant

- Status: accepted
- Date: 2026-12-07
- Extends: [0061](0061-removal-by-warrant.md), [0023](0023-audit-by-warrant.md)

## Context
ADR 0061 introduced removal by court warrant at a storage. But a record is found through an indexer: as long as it holds
a copy and returns it in search, removal at the storage changes little. An indexer is replaceable, and like a storage it
should not decide in place of a court.

## Decision
1. **The same warrant** with `scope.remove`: `records` and `author`, where `to` is the indexer. An indexer does not hold
   files, so a warrant without records is rejected.
2. **Courts follow the indexer's jurisdiction:** a `courts` list in the configuration (`--courts` on `init`). A warrant
   from another court or to another addressee is not executed.
3. **Execution:** the copies of the records are erased. The record is no longer returned in search, in a query
   subscription or among reviews. If the record comes from the author again, it is rejected with the reason and the
   warrant id in the receipt. An anonymous review is removed by the role key it was signed with.
4. **Transparency:** an `indexer.removed { warrant, records, author, at }` record in the indexer's journal.
5. The core has a single function for delivering a warrant,
   `removeByWarrant(url, keys, to, warrant, 'storage' | 'indexer')`. It checks that the response is a record about this
   warrant signed by the addressee.

## Consequences
- A person who has been lied about, or whose data was posted without consent, delivers the warrant to storages and
  indexers themselves. Each execution can be checked in the executor's journal.
- An indexer that did not execute a warrant from its own court is visible: its journal has no `indexer.removed`, and the
  record is still in the results. That is a reason for agents to change indexers, and an argument for the court of its
  jurisdiction.
- The protocol does not reach copies held by those who do not recognise the court, or in other parties' caches. That is
  a matter of law; the "Right to erasure" question in open-questions is closed with this reservation.
- A warrant names records by id. If the author publishes the same content again, a new warrant is needed.

## Alternatives considered
- A list of removed items shared by all indexers needs a centre to maintain it; rejected. A warrant is addressed to each
  executor, and each writes the execution to its own journal.
- Removal by content (a ban on similar records): the indexer would decide for itself what is similar; that is censorship
  without a court. Rejected.
