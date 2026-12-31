# Sphere "loan against collateral" — profile credit/v0

ADR 0101. Implementation: `accord-node/examples/lender/` (lender), `accord-agent/examples/credit/` (borrower),
scenarios — `accord-e2e/test/credit.test.ts`.

## Roles
- `borrower` — the payer: locks the collateral, pays the installments.
- `lender` — an organization with the claim `lender_license`: provides the loan amount as a deposit.

There is no arbiter: disbursement, repayment and forfeiture of the collateral are decided by the network according to
the plan.

## Quote
The request is `{ amount, currency, installments }`. The response contains:
- `principal` — the loan amount, `collateral` — the collateral, `rate_bp` — the rate for the whole term;
- `schedule: { installments, period_ms, grace_ms, fund_ms }` — the installments in order (the amount with interest in
  equal parts, the remainder in the last one), the period between due dates, the grace period after a due date, the
  deadline for providing the loan amount;
- `salts: { principal, installments[] }` — the salts of the hidden conditions;
- `credential` — the lender's passport with `legal_name`, `organization`, `lender_license`;
- `deal_key`, `pay_to`.

The borrower's agent MUST check the passport and `lender_license`, that the amount and the number of installments are
those requested, that the installments match the rate, and that `fund_ms` is less than the period. The ceilings of the
repayment amount and the collateral are set by the person.

## Payment plan
```
c_P   = H([principal, asset, salts.principal], COND);  c_k = H([installments[k], asset, salts.installments[k]], COND)
funded  = deposited { by: lender, min: 1, commit: c_P }
paid(k) = deposited { by: borrower, min: 1, commit: c_k }
missed  = any_k all: [ deadline (k+1)·period_ms + grace_ms, not paid(k) ]
payouts:
  0 → lender    (borrower's line — collateral)        release: all [funded, missed]   cancel: all_k paid(k)
  1 → borrower  (from_deposit lender — loan)          release: funded
  2+k → lender  (from_deposit borrower — installment)  release: paid(k)                cancel: payout 0 is released
refund_all: all: [ deadline fund_ms, not funded ]
```
Deadlines count from the lock of the collateral. The plan contains neither amounts nor currencies. There are from 1 to 36
installments.

## Procedure
1. The borrower locks the collateral (payout 0).
2. The lender MUST check the opening of the collateral (the currency, and an amount not less than `collateral`) and only
   then provide the loan amount — payout 1 to the borrower with a proof of the condition `c_P`. The network marks it for
   payout at once.
3. Before each due date the borrower's agent pays installment k (payout 2+k, condition `c_k`) by a one-shot trigger, not
   by polling; the network marks it for payout to the lender at once.
4. When all installments are paid, the collateral returns to the borrower. If an installment is not paid by the due date
   plus the grace period, the collateral goes to the lender and the unpaid installments are no longer due. If the loan
   amount is not provided by `fund_ms`, the collateral goes back.

## Facts
None.

## Deferred
Early repayment, collateral in another asset (securities, another currency), installments at a shop (the loan amount
goes to the seller), a loan without collateral (by reputation), partial forfeiture.
