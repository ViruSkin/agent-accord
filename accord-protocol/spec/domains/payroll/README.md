# Sphere "wages" — profile payroll/v0

ADR 0123. The pay of a period is locked at its start and released by the network's clock; a part may come in shares. Implementation:
`accord-node/examples/payroll/` (employer), `accord-agent/examples/payroll/` (worker), scenarios — `accord-e2e/test/payroll.test.ts`.

## Roles
- `employee` — a person, the author of the offers. `employer` — an organization, the payer.
- `arbiter` — mandatory in the deal of a period, drawn by the network after a dispute (spec 06).

## Contract
The employer's quote, only for the person it is meant for: `position`, `from`, `period_ms`, `salary` (sealed for both), `advance_bp`, `leave_days` a year of
`periods_per_year` periods, `period_days`, `notice_periods` ≥ 1, `severance_periods`, `shares?: { asset, venue, max_bp, price_age_ms }`. The agreement
carries the worker's passport (`human`, `anchor`), sealed for the employer. No money and no end date.

## Pay of a period
Request `{ contract, period, shares_bp }`: only the current period, `shares_bp` ≤ `max_bp` is the worker's choice. Response: `pay` (sealed), `ending?`, arbiters, `deal_key`,
`pay_to`. Both sides MUST compute `pay` themselves:
```
units     = floor(floor(salary · shares_bp / 10000) / price)          shares, whole units
money     = salary − units · price
advance   = floor(money · advance_bp / 10000)
on payday = money − advance + bonus + (last period: unused leave · floor(salary / period_days) + severance if the employer ended the work)
```
`price` is a result of a call auction (section 05) signed by `venue`, for `asset` in the currency of the salary, not older than `price_age_ms`; the agent MUST verify it. If
the employer has no shares or no recent price, the agent SHOULD ask for the whole pay in money.

A period is paid by one deal. The employer MUST lock the pay right after the conclusion and MUST NOT accept a deal whose quote is out of date
(a leave or a notice came after it). The agent MUST see in the network its lines in full, in the right unit, and tell the person at once if they are not there.

## Plan (payer — employer)
```
due = time payday ∧ not disputed
payouts:
  salary  → employee  tax   amount_from: ruling.salary | less.salary (by employee)   release: any [due, ruling]
  arbiter → arbiter   from_deposits   release: ruling   cancel: due
  advance → employee  tax   amount_from: ruling.advance   release: any [time middle of the period ∧ not disputed, ruling]     (if there is an advance)
  shares  → employee  tax   from_deposit: employer   amount_from: ruling.shares   release: any [due ∧ deposited(commit), ruling]   cancel: due ∧ not deposited   (if any)
refund_all: waive by employee;   dispute_event: disputed;   forfeit_from: ruling.forfeit
```

`tax` — the terms of tax of the kind `wages`, one part; the salt is the field of SHA-256(JCS({ t, k, p })): the terms of the contract, the number of the period, the pay (ADR 0135).
The employer deposits the guarantee of the arbiter's fee together with the pay. Either side may dispute before the payday.

## Leave and the end of the work
- `payroll.leave { contract, days }` → `{ leave_used }`: within the days earned; the pay does not change. Both sides keep the count.
- `payroll.notice { contract }` → `{ ending: { by, at, period } }`. The employer's notice is in the quote of the next period; for the agent it counts from there:
  `period` ≥ this period − 1 + `notice_periods`. The pay of the last period MUST NOT be locked before the notice. After it the contract gives no pay.
