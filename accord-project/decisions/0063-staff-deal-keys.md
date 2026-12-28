# 0063. An organization's employee: a role key for one deal on their device

- Status: accepted
- Date: 2026-12-08
- Extends: [0030](0030-open-questions-review.md), [0026](0026-meeting-over-near-channel.md)

## Context
The meeting and the facts of a deal are signed by the organization's node. In real life there is a courier at the door,
a cashier at the counter, a technician on a call-out. They need to sign for the organization from their own phone. The
organization's key must not be put on a phone: a stolen phone would give away everything — signing records, money, the
passport. ADR 0030 already decided that the protocol does not transfer signing rights to another did.

## Decision
1. **A role key per assignment.** Every deal has its own one-time role key. The node passes the employee the key of its
   role in one deal, sealed for the did of their device. The device signs the meeting and the facts with this key.
   Verifiers check nothing new: the signature is the same as that of the party to the deal.
2. **The list of employees** is private and kept by the node (`staff` in the configuration). A `staff.watch` stream from
   a did not on the list is refused.
3. **By event:** on subscribing, all active assignments arrive, and new ones at the moment they are issued
   (`staff.assign`). When the deal closes, is handed to another employee, or the employee is removed, `staff.release`
   comes at once and the device erases the key.
4. The device checks that the secret yields the key recorded in the deal for this role. A substituted key is not
   accepted.
5. The device submits a fact without hidden amounts to the network itself (`sendFact`). Facts with hidden amounts stay
   with the node: opening amounts is its job.

## Consequences
- A courier's stolen phone gives away only the open assignments on it, and only within the role. The organization's key
  is not there.
- An issued key cannot be revoked: it is the deal's key (changed by [0119](0119-replacing-a-role-key.md): it is replaced). The node sees every fact of its deals the moment it is written
  to the network and can open a dispute.
- Only the organization knows which employee handled the deal. The buyer sees the role, not the person.
- The organization's keys do not have to be split or issued with restrictions: the key model (ADR 0019, 0022) does not
  change.

## Alternatives considered
- **An employee key with authority from the organization** (a record "this key signs such-and-such for us until
  such-and-such a date", revoked by a record). Every verifier would have to follow the organization's journal and the
  authority rules. A stolen key is valid for all deals until revoked, and a revoked key can still be used to sign with
  an earlier date. Rejected: the key of a single deal is both narrower and simpler.
- **The employee's signature with the organization's signature on top.** Suitable for documents: a doctor signs with
  their own passport, the clinic on top (ADR 0014). But for a meeting at the door the node would have to be online at
  the moment of signing. For documents it stays as it was.
