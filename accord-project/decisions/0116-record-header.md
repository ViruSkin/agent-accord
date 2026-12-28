# 0116. The author signs the header of a record

- Status: accepted
- Date: 2026-12-28
- Extends: [0029](0029-redacted-records.md)

## Context
A private record is shown to outsiders as a redacted record in its place (ADR 0029). It carried only the id, and what confirmed it was
the `prev` of the author's next record. For the last record in a journal there is no next one yet, so what a mirror shows there rested on
the mirror's word, and hiding a public record looked the same as a private one.

## Decision
1. The author signs a short **header**: the place in the journal, the time, whether the record is public, and the hash of the contents.
   The id of the record is the hash of the signed header.
2. A redacted record is this header with the author's signature. It is verified like any other record, wherever it stands.
3. A record that is not public has a random `salt` in the hashed contents, so the contents cannot be guessed from the header.
4. A public record may be redacted only openly: with the id of the court warrant it was removed under (spec 13).
5. Two different headers in one place are a fork proof, even if both records are private.

## Consequences
The time of a private record is now visible to outsiders. Before, it could be told from its neighbors anyway.
