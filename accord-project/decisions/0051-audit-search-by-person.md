# 0051. Finding a person's transactions by warrant: transaction tags

- Status: accepted
- Date: 2026-12-05
- Extends: [0023](0023-audit-by-warrant.md) (audit by warrant)

## Context
A court issues a warrant for a person: find their transactions. Audit copies in the network do not name the author, so to
find one person's transactions the auditors would have to open everyone's copies. That would disclose the transactions of
all people.

## Decision
1. **Each auditor has a tag key for the person:** `h_i = HMAC(auditor secret, did)`. The auditor gives it only to the
   person themselves.
2. **A tag on every shielded transaction:** a random `r` and one tag `HMAC(T_S, r)` for each set `S` of `k` auditors,
   where `T_S` is assembled from the `h_i` of the auditors in the set. The tags are random: without `T_S` they cannot be
   linked, and a single auditor cannot assemble `T_S`.
3. **A search warrant** (`scope.person`): the auditors give the `h_i` of the person sought to whoever the warrant named;
   that party finds the tags and gets the transaction ids without opening a single copy. Opening needs a separate warrant.
4. **The auditor's journal** shows that a search took place, under which warrant and for whom, but not who was searched
   for: the journal is public.
5. The network checks the structure of the tag but not its correctness. A false tag shows up when the copy is opened
   (the author is named in the copy).

## Consequences
- The auditors' addresses are in the genesis; a wallet gets its tag keys from the auditors once.
- `k` of `n` auditors means `C(n, k)` tags per transaction (for 2 of 3, three tags of 16 bytes each).
- The network's test vectors were regenerated (the tag is in the copy).
- Deferred: a proof of the tag's correctness in the transaction itself (it needs a proof scheme with a key bound to the
  passport), together with the network's move to post-quantum proofs.

## Alternatives considered
- **A permanent person tag** (one for all transactions). All of a person's transactions are linked for everyone — rejected.
- **A threshold PRF (OPRF) with one key across all auditors.** Fewer tags, but post-quantum threshold OPRFs are not
  mature; sets of `k` auditors give the same threshold on HMAC.
