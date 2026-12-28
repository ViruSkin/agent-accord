# 0061. Removal from storage: by court warrant, with a journal entry

- Status: accepted
- Date: 2026-12-07
- Extends: [0023](0023-audit-by-warrant.md), [0032](0032-storage.md)

## Context
A storage serves files and journal mirrors on behalf of participants. Sometimes they must not be kept: a photo of a
person taken without consent, defamation, other people's personal data. What has been signed cannot be erased
everywhere, but a storage can stop keeping and serving it. Without rules this is either censorship by phone call or
refusal to obey the law.

## Decision
1. **Only by court warrant** — the same warrant as for audit (ADR 0023), of the `remove` kind: file digests, ids of
   records in an author's journal; `to` is the storage. Which courts to trust is decided by the storage according to its
   jurisdiction (`courts`).
2. **Execution:** the file is erased and answers 451 with the warrant id, and a repeated upload is refused; a record in
   a mirror is replaced with a redacted record, so the author's journal chain stays verifiable.
3. **Transparency:** every execution is a `storage.removed` record in the storage's journal with the warrant itself.
   Nothing can be removed quietly: anyone can see what was removed, when and by whose warrant.
4. Anyone may deliver the warrant — the injured person, the court, their agent: what counts is the court's signature,
   not the sender.

## Consequences
- A storage does not decide for itself what to remove, and cannot remove without a trace.
- Copies in other parties' caches and at indexers remain: a warrant binds only the one it was issued to. For indexers,
  see ADR 0062.
- A storage contract for a removed file loses its proofs; the execution record is the storage's argument before the
  arbiter.

## Alternatives considered
- Removal at the request of the record's author: the author can already make the record private or stop serving it;
  other parties' copies are not theirs.
- Quiet removal without a record opens the way to censorship without a trace; rejected.
