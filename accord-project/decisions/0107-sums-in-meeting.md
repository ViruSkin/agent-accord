# 0107. The signature at a meeting also covers hidden amounts

- Status: accepted
- Date: 2026-12-28
- Extends: [0013](0013-domain-rental.md) item 6 (the `about` field), [0026](0026-meeting-over-near-channel.md); alongside
  [0106](0106-amount-named-once.md)

## Context
On a rental return or on moving out, a person confirms the act by a meeting: `about` is the act's hash, and the amounts
are in the act. But the amounts go to the network separately, as hashes, and the network does not know whether they are
the same. An owner could show an act saying "one day — ฿250", get a signature, and put the hash of a fee for all the
days into the fact. The rental fee is paid out at once, with no objection period: there was nothing left to dispute.

## Decision
- A fact with a meeting proof from which a plan takes amounts carries `act` (the act's hash) and
  `about = sha256({ act, sums })`: the person's signature covers both the act and the amount hashes. The network
  recalculates `about` itself.
- The act arrives on the device together with the openings of the hashes. The agent calculates for itself how much it
  should be, checks that the hashes open to exactly these amounts, and only then confirms the meeting.

## Consequences
- The amount the person agreed to at the meeting is the one that will be paid. The network still does not see it.
- The vehicle rental and home lease profiles are affected; the meeting token format did not change.

## Alternatives considered
- **An objection period for every amount.** Rejected: the money would wait for nothing, as the person has already
  confirmed everything.
- **A list of amounts in the meeting token itself.** Rejected: it changes the format for something a hash already gives.
