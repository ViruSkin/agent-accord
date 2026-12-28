# 0101. The "secured loan" sphere

- Status: accepted
- Date: 2026-12-17
- Extends: [0087](0087-domain-exchange.md) (hidden deposit condition), [0037](0037-domain-lease.md) (scheduled payments)

## Context
A loan is a promise to pay in the future. The network cannot force a wallet to pay tomorrow, and trusting the lender's
honesty ("instalment received", "I will return the collateral") means depending on an intermediary again. The
disbursement, the instalments and the fate of the collateral need to be decided by the network.

## Decision
1. **One deal for the whole loan** (profile `credit/v0`): the borrower locks the collateral, the lender puts in the loan
   amount as a deposit with a hidden condition, and each instalment is also a deposit with the hidden condition of its
   own number.
2. **The plan decides everything:** the loan goes to the borrower as soon as it is put in; an instalment goes to the
   lender as soon as it is put in; after all instalments the collateral goes back; if an instalment is not put in by the
   deadline plus the grace period, the collateral goes to the lender and the remaining instalments are cancelled.
   Amounts and currencies are hidden: deposit proofs are checked against the condition hashes.
3. **The borrower's agent puts in the instalments itself** — by a one-shot trigger before each date in the schedule (not
   by polling); after a restart, again from the schedule.
4. The lender is an organization with a licence (`lender_license`) from a registry; no arbiter is needed.

## Consequences
- The core did not change: everything is done with plan conditions, deposits and hidden conditions.
- The lender cannot seize the collateral without a default and cannot "fail to notice" an instalment; the borrower
  cannot take the collateral without repaying the loan.
- Deferred: early repayment, collateral in another asset, shop installments, an unsecured loan, partial seizure.
