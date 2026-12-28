# 0079. Earnest money and the preliminary agreement: a general plan rule

- Status: accepted
- Date: 2026-12-15
- Extends: [0078](0078-domain-property.md) (transfer of title), spec 05 (payment plan, payouts from a role's deposit)

## Context
Parties often reach an agreement before they are ready to settle: a flat in a month, when their own is sold; a car when
the loan comes through; a banquet, a tour, a crew for a big job booked half a year ahead. Today this is a "preliminary
agreement" and earnest money in cash:
- the buyer changed their mind — the earnest money stays with the seller; the seller changed their mind — they must
  return double, but that can only be extracted through a court;
- the earnest money is handed over in person, and getting it back when the deal fell through by nobody's fault is again
  a matter of trust;
- parties often confuse earnest money with an advance, and the dispute starts with words.

More than one sphere needs this mechanism: it applies wherever terms are agreed now and paid later.

## Decision
1. **A preliminary agreement is the same sphere agreement with all its terms but with deferred payment.** There is no
   separate "main contract": its terms are already signed, and the payer puts in the remainder by the deadline. A sphere
   profile builds its ordinary plan and turns it into a plan with earnest money by the general rule (spec 05 §Earnest
   money).

2. **Earnest money** is a payer's line: it is locked when the deal opens and counts towards the price of the earnest
   money's recipient. **Counter-earnest** is the recipient's deposit of the same amount (a payout to the payer from the
   recipient's deposit). So "double" is enforced by the network, not by a court.

3. **The remainder is due by `due_ms`.** The main plan's payouts that the payer would have locked at once come from
   their deposit instead: they put it in later. "Paid" is the `deposited` condition: the payer's deposits are no less
   than the remainder (the network checks this with the lock proof). All deadlines of the main plan shift by `due_ms`:
   the main contract starts no later than the payment deadline.

4. **Whoever backs out loses:**
   - the payer backed out (the `withdraw` fact) or did not put in the remainder by the deadline: the earnest money goes
     to the recipient, the counter-earnest is returned;
   - the recipient backed out before payment (`withdraw`) or through a fault named by the sphere profile (`fault`): the
     earnest money goes back and the counter-earnest goes to the payer — double;
   - the recipient did not put in the counter-earnest by `counter_ms`: there is no contract, the earnest money goes
     back;
   - the deal fell through by nobody's fault (the profile names a `void` condition, for example an agency's refusal), or
     the parties separated by consent (`agree` on the `release` fact): both amounts are returned;
   - the deal was performed: the earnest money goes to the recipient towards the price (when the main plan pays them),
     the counter-earnest is returned.
   After the remainder is paid `withdraw` no longer means anything: the main plan applies from then on.

5. **Dispute** — as in the main plan: if it has an arbiter, their ruling releases both earnest lines too (amounts
   `earnest`, `counter`).

6. **A common helper in the core** — `withEarnest(plan, terms)`: the core does not know spheres, and there is one rule
   for all. Applications: transfer of title (ADR 0078) — earnest money for a flat or a car, the remainder by the
   deadline, then registration; contract works (ADR 0036) — a crew is booked in advance, the earnest money goes towards
   the first stage.

7. **Until the remainder is paid, the main plan's "everything back" does not apply** (`refund_all` only together with
   "paid"). Otherwise the payer could get the earnest money back without backing out: for example, by stopping the work,
   which in a staged plan returns everything.

## Consequences
- Earnest money works in any sphere with a payment plan: bookings, works, transfer of title, large orders.
- The network does not need to change: everything rests on payouts from a role's deposit and the `deposited` condition.
- The lower bounds of two amounts are revealed to the network: the remainder and the counter-earnest (in the `deposited`
  condition). A profile where this is undesirable does not offer earnest money.
- The payer's deposits for a dispute (the arbiter's fee) also count in `deposited`; they are put in after the remainder
  is paid and do not affect the outcome.
- Deferred: the remainder in several scheduled payments (installments); earnest money in favour of a third party;
  earnest money in open escrow.
