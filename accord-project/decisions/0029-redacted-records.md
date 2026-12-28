# 0029. Private records when serving a journal

- Status: accepted
- Date: 2026-11-28

## Context
A journal record can be private: `"private"` (the author only) or `{ to: [...] }` (the addressees). A journal is a
chain: each record refers to the id of the previous one. By serving the whole journal, a participant gave private
records too to anyone who asked; they cannot be thrown out — the chain would break, and a verifying party could not tell
an omission from a substitution.

## Decision
Instead of a private record an outside reader is given a **redacted record**
`{ v: 0, redacted: true, author, seq, prev, id }`.
- The chain is verified: `seq` is in order, `prev` is the id of the previous one; the redacted record's id is confirmed
  by the author's next record.
- A redacted record reveals only that there is a private record in this place — without its type, addressees or time.
- An addressee receives the record itself; the author receives everything.
- A key rotation record is always public.

## Consequences
- `accord.log.get` and the WebSocket subscription serve redacted records; `fetchLog` and `subscribeLog` verify the chain
  with them and return only readable records to the reader.
- The reference example is `test-vectors/v0/logs-redacted.json`.

## Rejected
- Throwing out private records — breaks the chain.
- Encrypting a private record right in the journal — a cipher under an old key will sooner or later be broken, and by
  then everyone has the body.
- A separate journal for private records — two orders for one author, and forks between them cannot be proved.
