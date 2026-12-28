# 0008. Insurer: the obligation is backed by a deposit in the deal

- Status: accepted
- Date: 2026-11-23

## Context
Escrow protects the payer's money, but not everything. In commerce the shop is left with a risk: it handed
the goods over for delivery, the goods were lost, the buyer was refunded — and the shop no longer has the goods. The
carrier's deposit equals the arbiter's fee and does not cover the value of the cargo.

An insurer takes on this risk for a premium. The question is how to make its promise believable.

## Decision
- **The insurer is a role in the agreement** (`insurer`). It signs the agreement like the other parties.
- **The coverage lies in the deal.** As soon as the payment is locked, the insurer puts up a deposit for the whole
  coverage. If it has not done so by the handover deadline, the deal is refunded in full.
  So there is no need to check its solvency or to accredit it.
- **Payouts from a role's deposit** (`from_deposit`) are a general ledger mechanism:
  - the insurer's premium is taken from the insured party's deposit;
  - the indemnity comes from the insurer's deposit;
  - the remainder of the deposits returns to those who put them up.
- **The insurer does not decide.** The indemnity is released only by a fact from an independent party — in
  commerce this is the arbiter's ruling (`indemnity`). The insurer cannot be the arbiter in the same deal.
- **In commerce the shop takes out the insurance**: it names the insurer in the quote. The buyer does not pay
  for the insurance; the total does not change for them.

## Consequences
- The insurer's capital is frozen for the duration of each deal. This is expensive, but honest for a concept.
  Risk pools and partial backing come later.
- No arbiter, no insurance.
- A claim without a dispute (the insurer itself admits the case) is deferred.
