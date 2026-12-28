# 0119. A role key given to a staff member can be taken back

- Status: accepted
- Date: 2026-12-28
- Extends: [0063](0063-staff-deal-keys.md), [0115](0115-key-lifecycle.md)

## Context
A staff member's device holds the role key of a deal. The key is named in the deal, so ADR 0063 considered it irrevocable: a dismissed courier
could sign for the organization until the deal closed.

## Decision
1. A deal key commits to its next set from the start, as a participant's own key does. The did in the deal is the hash of the first set and does not
   change when the key is replaced.
2. A device gets the present secret and the public history, never the next secret. It can sign, but cannot replace the key.
3. When an assignment in an open deal is withdrawn, the organization's node replaces the key and tells the network. From that block on the
   former secret is worth nothing, even if the device never hears about it.
4. The replacement does not count against the deal's allowance of operations: the former holder cannot block it.

## Consequences
- Nothing new for those who verify: this is the ordinary key rotation. No new kind of transaction.
- What the staff member signed before the replacement stays valid.
- Between the withdrawal and the block there is a moment when the former device can still sign.
- A deal key takes longer to make, so a party keeps the ones it uses in memory.
