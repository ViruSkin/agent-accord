# Sphere "savings" — profile savings/v0

ADR 0171. A deposit in a bank with interest and a guarantee fund. Implementation: `accord-node/examples/savings/` (bank, fund), `accord-agent/examples/savings/` (saver), scenarios —
`accord-e2e/test/savings.test.ts`.

## Roles
`saver` — the payer; `bank` — the claim `bank_license`; `fund` — the claim `guarantee_fund`. The bank and the fund have a reserve behind promises (spec 12) each. There is no arbiter: the network
decides everything.

## Quotes
- The bank, `{ amount }` → `what: "deposit"`, `principal`, `full` (with interest at the term), `early` (if withdrawn before it, not less than the principal), `plan { take_ms, term_ms, grace_ms, fund_ms }`,
  `salts { full, early }`, `reserve`, `credential`, `deal_key`, `pay_to`.
- The fund, `{ bank }` → `what: "guarantee"`, `bank`, `limit`, `salt`, `reserve`, `credential`, `deal_key`, `pay_to`. The guaranteed sum is the smaller of `full` and `limit`.

## Plan (payer — saver)
```
taken = fact taken by bank ∧ fact guaranteed by fund
back  = taken ∧ (deposited by bank, commit full  ∨  withdraw by saver ∧ deposited by bank, commit early)
paid  = taken ∧ deposited by fund, commit guaranteed
over  = deadline take_ms + term_ms + grace_ms + fund_ms
payouts:
  0 → bank                       release: taken
  1 → saver  from_deposit: bank  release: back   cancel: paid ∨ over
  2 → saver  from_deposit: fund  release: paid   cancel: back ∨ over
refund_all: not taken ∧ (deadline take_ms ∨ cancel by saver)
```
The conditions of deposits are hidden (spec 12 §Shielded escrow): the network checks the sums and does not see them.

## Procedure
1. The agent MUST check both claims, the interest and both reserves with this deposit added.
2. `taken` and `guaranteed` MUST be stated only after the network has accepted a statement of promises with this deposit (`full` for the bank, the guaranteed sum for the fund). One of them has no room —
   the money comes back to the saver.
3. The agent MUST check both promises in the statements and tell the person of a problem: there is still time to withdraw.
4. The bank puts the money back by a one-shot trigger before the term, or at once on `withdraw`.
5. `grace_ms` after the term or after `withdraw` the bank has not paid: the fund MUST put the guaranteed sum in by itself. It is then the one who has suffered: the regulator accuses the bank's reserve,
   `to` — the fund.

## Deferred
Topping up, interest paid monthly, one limit of the fund for all deposits of a person in a bank, a deposit passed to another bank.
