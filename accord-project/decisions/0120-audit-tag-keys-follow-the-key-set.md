# 0120. Audit tag keys follow the auditor's key set

- Status: accepted
- Date: 2026-12-28
- Extends: [0051](0051-audit-search-by-person.md), [0115](0115-key-lifecycle.md)

## Context
A person's operations are found under a warrant by tags made with keys the auditors issue (ADR 0051). Those keys did not change when an auditor
rotated its own. A rotation should renew everything that depends on the secret, without losing the ability to find earlier operations.

## Decision
1. A tag key is derived from the secret of one key set of the auditor and carries its number.
2. A tag names the key set numbers of the auditors. They are the same for everyone, so they say nothing about the person.
3. The network knows the auditors' rotations and refuses tags of a former set. For 10 minutes after the rotation they still pass: operations
   prepared just before it are on their way.
4. A wallet notices the rotation from the network and takes a new tag key. The auditor's answer also shows its present key set, for which the
   wallet seals the copies.
5. Under a search warrant the auditor gives the person's tag keys of all its sets: operations of any time are found.

## Consequences
- After a rotation a wallet needs the auditor to be reachable once. Until then it cannot make shielded operations in that jurisdiction, as with a new
  wallet.
- The auditor keeps the secrets of its former sets as long as earlier operations may have to be opened.
- A rotation does not re-encrypt what is already in the network.
