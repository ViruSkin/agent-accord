# 0099. Tax in the deal

- Status: accepted
- Date: 2026-12-17
- Extends: [0023](0023-audit-by-warrant.md) (audit by warrant), [0049](0049-turnover-report.md) (turnover report)

## Context
The tax authority sees an organization's revenue from the turnover report and checks completeness by warrant — after the
fact. It is more convenient for the state to withhold tax at the moment of payment, as a bank does, but in the network
the amounts and currencies of deals are hidden, and a node cannot calculate the share.

## Decision
1. **Rates are in the network.** The jurisdiction's tax authority (a member of the auditors with `tax: true` in the
   genesis) uses the `tax.rate` transaction to set a rate for a currency of its jurisdiction and the treasury's shielded
   address. The rate table (up to 8 currencies) is in the state root.
2. **A taxable payout** is a `tax` flag in the deal's plan. The recipient claims the line of such a payout with a new
   circuit `claimtax`: it checks that the table is the one whose hash is in the network, finds the rate for the line's
   hidden currency and splits the payout: to the recipient net of tax, to the treasury the tax as a separate note.
3. Neither the amount, nor the currency, nor the recipient is disclosed: the network sees only the hash of the table and
   three new notes.

## Consequences
- Tax cannot be "forgotten" in a deal where it is declared: the network will not accept another way of claiming the
  line.
- Whether to declare a payout taxable is decided by the sphere profile and the law of the jurisdiction; what was not
  declared is visible in the turnover report and by warrant (ADR 0049, 0023).
- The jurisdiction's auditors from the genesis got an organization's transaction limit.
- Deferred: reliefs and different rates within one currency (by kind of goods), a tax on the buyer on top of the price.
