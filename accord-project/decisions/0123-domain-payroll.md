# 0123. The "wages" sphere: pay locked in advance, a part in shares

- Status: accepted
- Date: 2026-12-28
- Extends: [0040](0040-domain-hire.md) (hiring), [0099](0099-tax-in-deal.md) (tax in the deal), [0091](0091-securities.md) and
  [0092](0092-call-auction.md) (securities and the auction price)

## Context
Hiring ended with a contract, and the money was left out. In life a person works first and hopes to be paid later: a delay, "there is no money
this month", a final pay without the leave are discovered when the work is already done. And one more thing: a promise of a pension is worth as
much as the one who promised it. Owning a part of companies is property of one's own, so a person should be able to take a part of the pay in shares.

## Decision
1. **Profile `payroll/v0`.** A contract without an end date holds the terms. Each period is a separate deal under it (spec 05 §Recurring
   payments), but the money is locked at the **start** of the period, not on the payday. The network releases the advance and the pay by its own
   clock: after the lock nothing depends on the employer.
2. **The worker's agent comes for the pay**, by a one-shot trigger at the start of the period, and recomputes it. If the pay is not
   locked, the person learns it on the first day, not on the last.
3. **Only the worker can lower the pay** (the fact `less`, unpaid days). An employer who thinks the work was not done opens a dispute before the
   payday.
4. **A part in shares is the person's choice** for each period, within the limit of the contract. The price is a signed result of a call auction of the
   venue named in the contract: neither side can invent it. Whole units only, the rest stays in money. The shares are a deposit
   with a hidden condition: the network sees neither the company nor the number. They belong to the person at once: no vesting.
5. **The end of the work** is a notice by either side. The last pay includes the unused leave and, if the employer ended the work, the severance; both sides
   compute it by one function.
6. The tax is withheld at every payout by proof (ADR 0099). The rate for shares, if any, is set by the tax authority of the jurisdiction the same way as for a currency.

## Consequences
- The core did not change. The check of an auction result depended on the order of the fields in JSON; this is fixed in the core.
- Paying many people is many independent deals: one stuck deal does not hold the others.
- The employer needs the money a period earlier than today. This is the price of the guarantee, and it is on the one who hires.
- Deferred: hourly pay by shifts, sick leave paid by an insurer, tax scales and deductions, several jurisdictions in one contract.
