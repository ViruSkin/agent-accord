# 02. Records and journal

## Purpose
How a participant publishes data: record format, signature, journal, visibility.

## Record (v0)

Logical fields of any record:

| Field | Purpose |
|---|---|
| `v` | Record format version, currently `0` |
| `author` | Author's identity |
| `seq` | Sequence number in the author's journal |
| `prev` | Identifier of the previous journal record; `null` for the first one (`seq` = 0) |
| `type` | Record type (a core type or a type from a sphere profile) |
| `schema` | Reference to the content schema or `null` |
| `body` | Content |
| `visibility` | `"public"`, `"private"` or `{ "to": [did, …] }` |
| `created_at` | Creation time by the author's clock, RFC 3339 in UTC (`…Z`) |
| `salt` | `null` in a public record; otherwise 16 random bytes, base64url |
| `sig` | Author's hybrid signature (spec 01 §Signature), base64url without padding |

## Canonical serialization, signature, identifier (v0)
- The canonical form is **JCS (RFC 8785)** in UTF-8.
- Numbers MUST be safe integers (|n| ≤ 2⁵³−1). Fractional values (money, weight)
  are passed in minimal units or as a string.
- Extra fields are NOT ALLOWED.
- **The record header** (ADR 0116) is `{ v, author, seq, prev, created_at, open, content }`: `open` is whether `visibility` is
  `"public"`, `content` is the hashId of `{ type, schema, body, visibility, salt }`.
- Bytes to sign: `"accord/record/v0\n"` ‖ JCS(header).
- Record identifier: `sha256:` + hex(SHA-256(JCS(header with `sig`))). It is the same for the record and for its header alone.
- Test vectors: [../test-vectors/v0/records.json](../test-vectors/v0/records.json).

## Journal (v0)
- A journal is the records of one author with `seq` = 0, 1, 2… without gaps. Each record's
  `prev` is the identifier of the previous one; for the first it is `null`.
- The **journal head** is the last record: (author, `seq`, identifier).
- A verifying party that already knows the head MUST accept only a continuation from it.
  A gap, a reordering or a `prev` mismatch — the journal is rejected.
- A **fork** is two correctly signed, different records of one author with the same
  `seq`. A pair of such records is a **fork proof** that anyone can verify.
  A fork means that the author shows different participants a different history or that
  its key is compromised. What to do next — §Fork below.
- **Keeping.** The journal is kept by its owner: a node keeps it itself, an agent keeps it where it runs.
  Indexers hold copies of public records. Only the owner and the addressees have
  private records.
- Test vectors: [../test-vectors/v0/logs.json](../test-vectors/v0/logs.json).

### Key rotation in the journal
An `accord.keys.rotated` record (its body is a rotation record, spec 01 §Key rotation) announces the author's new
key set. All records after it MUST be signed by this set or a later one; a record signed by a former set is
rejected by the verifying party, whatever `created_at` it carries.

## Reading the journal (v0)
- Request: an `accord.log.get` envelope to the journal owner, body `{ from_seq, limit }`
  (`limit` defaults to 100, maximum 200: a record with a hybrid signature weighs about 14 KB).
- Response: `accord.log.records`, body `{ head, records }`. `records` holds the records with
  `seq` starting at `from_seq`, in order.
- The page MUST fit into the size of a message (section 10), so it MAY be shorter than asked. The reader goes on from the next `seq` until it has the
  record of `head`; an empty page is the end. `head` is `null` for an empty journal.
- The reader MUST verify what it received as a chain from the head it already knows.
- The response includes only records the reader is allowed to see.
  A private record is served to an outsider as a redacted record in its place, so the chain does not break (§Private
  records).
- Subscription to new records is over WebSocket (section 10 §WebSocket).

## Response (v0.1, ADR 0020)
A response is a participant's record about someone else's record. The standard core schema is `accord.responses`
(`RESPONSES_SCHEMA` in accord-core):
| Type | Fields | Key |
|---|---|---|
| `response.comment` | `about`, `about_author`, `text`, `parent?` — a reply to a comment about the same record | — |
| `response.reaction` | `about`, `about_author`, `value` | `about`: one per record from an author |
| `response.check` | `about`, `about_author`, `verdict` (`confirmed` \| `disputed` \| `misleading` \| `unverifiable`), `text`, `evidence[]` | `about` |

- `about` is the record id, `about_author` is its author. A response lives in the journal of the response's author. Only
  they can delete it (with a new record); anyone who displays it can choose not to.
- An indexer that accepts responses publishes this schema next to its own. Its own restrictions are set by rules (03
  §Indexer rules): about which records, how many, for whom.
- The object key of a schema MAY be a field of type `string`, `ref` or `did` (03 §Meta-schema).

## Requirements (draft)
- A record MUST be serialized canonically so that its signature verifies unambiguously.
- A record's identifier MUST be the hash of its canonical representation.
- **Storing one's own journal.** Two processes MUST NOT write one journal at the same time, and a record MUST be on the disk
  before it is shown to anyone: a record lost in a crash and written anew with the same `seq` is a provable fork of one's own.
- Records are immutable. A correction or revocation is a new record that refers to the old one.
- Private records MUST NOT be passed to indexers; their content SHOULD be encrypted
  for the addressees.

## Private records (v1, ADR 0029)
A **private record** of the journal (not to be confused with a note, the shielded record of money in the network) is a
record with `visibility` `"private"` or `{ to: [...] }`. It stays in the journal chain, but only the author and the
addressees receive its content.
- When serving the journal (`accord.log.get`, WebSocket subscription), a participant MUST replace each record that the
  requester has no right to read with a **redacted record**: `redacted: true`, the header of the record and its `sig`.
- A party verifying the chain MUST check a redacted record like any other: the author's signature over the header, `seq` in
  order, `prev` — the id of the previous record. So nobody but the author can add, replace or continue anything in a journal,
  including after its last record.
- `open: true` in a redacted record means that a public record is being hidden. It MUST be rejected unless it has the
  field `removed` — the id of the court warrant under which the contents were removed (section 13): hiding is then stated
  openly, by whom and on what grounds.
- A redacted record reveals neither the type nor the addressees — only that there is a private record in this place and its
  time. The contents cannot be guessed from `content`: `salt` is known only to those who have the record.
- A key rotation record (`accord.keys.rotated`) MUST be public: without it outsiders cannot verify signatures made after
  the rotation.

## The journal when the device is offline
A person's journal is held and served by their gateway (`accord-gateway`): it is always online, while keys and
confirmations stay with the person. The person's own device MAY keep a copy; there is one journal, and the author sets
the order. When the gateway is offline too, or there are too many readers, the journal is served by mirrors in storages
(section 13).

## Fork
A fork proof (two signed records with the same `seq`) can be verified by anyone.
Format: `{ author, seq, records: [record, record] }`.
- An indexer SHOULD stop serving the author's records after a fork and serve the proof instead of them
  (03 §Response, field `forks`). The indexer rejects a repeated registration of such an author (`chain_mismatch`).
- **How an indexer finds out.** By itself: the author's journal does not continue the known head — the indexer fetches
  the whole journal and compares it with the records it has already seen (the copies and the last record received); a
  different record found in the same place is the proof. Two different redacted records in the same place are
  a proof as well: their headers are signed. From others:
  `indexer.fork` with the proof → `indexer.fork.accepted`; anyone MAY send it; the indexer MUST verify it itself.
- An agent that has received a proof from one indexer MUST NOT trust this author's records from others and
  SHOULD pass the proof on to those who still serve the author — immediately, in response to their results.
- A verifier that issued the author a passport MAY revoke it (section 09): a fork means showing different participants
  a different history.
- There is no automatic revocation of keys: a fork may also have been made by a key thief, and key rotation is the
  owner's business (section 01 §Key rotation).

## Open questions
- Right to erasure: what to do with copies in indexers after a record is revoked. A signed record cannot be "erased"
  from everyone; indexers can be obliged by a rule not to serve what has been revoked. This needs a norm of law, not
  just a protocol.
