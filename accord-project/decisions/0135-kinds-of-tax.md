# 0135. Kinds of tax: several rates, and only the sides know which one applies

- Status: accepted
- Date: 2026-12-29
- Extends: [0099](0099-tax-in-deal.md) (tax in the deal), [0134](0134-tax-sealed-in-proof.md) (the proof seals the tax)

## Context
There was one rate per currency. A state taxes bread, medicines, a television and a salary differently, and one purchase often holds things of several kinds. Naming the kind openly in the plan would tell the whole network what
people buy.

## Decision
1. **The tax authority sets a list of rates** for a currency: up to 8 kinds, each with its name and rate. The names are the state's matter. The first one is the ordinary rate.
2. **The plan has only a hash** of the terms of tax. The terms are up to four parts of the payout, a kind and a share for each, and a salt. The recipient and the payer know them from the opening of the line.
3. **The proof divides the payout by the shares** and taxes each part at the rate of its kind. If less is paid out than was locked, every part gets smaller in proportion.
4. **A kind that is not in the table is taxed at the ordinary rate**: an invented name gives nothing, and withdrawing a rate does not stop anybody's payout.
5. **The recipient does not take an opening with other terms for a payment**, since the payout could not be claimed.
6. **The choice of a kind is checked afterwards**: the audit copy of a payout holds the terms, and a copy with false ones does not match the hash in the plan. The network cannot know what bread is.
7. **In commerce** the shop names the kinds in its quote, sealed for the buyer. Pay is always of the kind `wages`.

## Consequences
- The network sees that a payout is taxable, but not at what rate or for what.
- Zero-rated goods go the same way as the others: their absence of tax is not visible.
- The table, the circuit `claimtax` and the flag `tax` in a plan have changed.
- One payout has at most four kinds; an order with more is divided in two.
- A tax on top of the price, paid by the buyer separately, is still deferred: the price includes the tax.
