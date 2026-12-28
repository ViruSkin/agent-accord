# 0021. Bond to a host with complaints through an arbiter

- Status: accepted as a direction
- Date: 2026-11-27
- Related: ADR 0018 (classifieds board), ADR 0020 (news), spec 06 (arbitration)

## Context
A host (a classifieds board, a news indexer) needs the author to have something at risk behind a record: a bait listing
or an eyewitness's made-up fact must cost money. A deposit for a listing already existed, but it could not be lost: a
payout to the host required the signature of the author themselves. The decision cannot be given to the host either — it
would take money from whomever it liked.

## Decision
**A common profile `bond/v0`** — an example on top of the core, not part of the protocol (`accord-agent/examples/bond`,
`accord-indexer/examples/bond`). One deal with three roles:
- `author` — puts up the bond (in the network's escrow, a private deal);
- `host` — the platform; its quote has: the amount, the term, its arbiters, the cap on the arbiter's fee, its rules;
- `arbiter` — **drawn by lot** among the common ones: the host has its list (accredited arbiters of its accreditors),
  the person has those accredited by their accreditors, with a fee no higher than the host's cap. The host checks the
  lot itself.

**How a bond lives:**
- No complaints — the bond returns to the author by itself: they took the record down, the host released it
  (`released`), or the term ended.
- A complaint is a message to the host (about which record, what is wrong, evidence), not a public record.
- The host decides whether the complaint deserves a case. If it does, the host puts up the arbiter's fee with **its
  own** deposit, reports the dispute to the network (`disputed`) and sends the arbiter a statement with the complaint.
  From that minute the author's bond no longer returns by itself.
- The author gives explanations to the arbiter.
- The arbiter decides with a `ruling` fact: how much of the author's bond the host gets (`host`) and whose deposit pays
  the arbiter (`forfeit`). If the author is right, the host gets nothing, its deposit goes to the arbiter, and the
  author's bond returns. If wrong, the author's bond goes to the host.

The host cannot take the bond on its own: without a dispute there is no ruling, and a dispute costs it the arbiter's
fee. So it does not bring empty complaints to the arbiter.

**Where it is applied:**
- **Classifieds board** — the deposit for each listing is now `bond/v0`. If the author is wrong, the listing comes down
  by itself (there is no bond any more).
- **News** — an eyewitness's bond is **optional**: one bond for a term covers all their facts. With a bond the limit of
  facts per hour is higher, and the facts refer to the bond. If the eyewitness is wrong, the indexer no longer shows any
  facts under that bond. Without a bond an eyewitness works as before: a bond must not cut off honest people without
  money.

## Consequences
- A complaint is a common mechanism for any host with a bond; new hosts take the profile as is.
- If the author won the dispute, the bond came back in full, but the bond deal is closed. A listing on the board needs a
  new bond; an eyewitness's facts remain visible.
- The arbiter's fee in a dispute won by the author is the host's expense. That is the price of a mistaken complaint.

## Deferred
- The complainant puts up the deposit for the dispute (then a dispute can be opened without the host).
- Appeal.

## Alternatives considered
- The host decides — simpler, but the host becomes a judge in its own case.
- A bond that cannot be lost — deters nothing.
- A separate bond in each sphere — the same thing twice; the mechanism is one.
