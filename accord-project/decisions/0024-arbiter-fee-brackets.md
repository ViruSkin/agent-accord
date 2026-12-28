# 0024. Arbiter's tariff: brackets by deal amount

- Status: accepted
- Date: 2026-11-28
- Extends: [0021](0021-bond-complaint-arbiter.md), section 06 of the specification

## Context
All parties to a deal see the arbiter's fee: from it each of them repeats for itself the filtering out of expensive
arbiters before the lot is drawn. The deal amount, meanwhile, is sealed — only the requester and the arbiter know it.
But the tariff was a percentage of the amount with a lower and an upper bound. So between the bounds the open fee
divided by the percentage gave the amount itself: the carrier, the insurer or anyone who sees the offer learned the
purchase price. This was a known leak in the WhitePaper.

## Decision
1. **The tariff is brackets.** `tariff: { currency, brackets: [{ upto, fee }, …] }`: all deals for an amount from the
   previous bracket's bound (exclusive) to `upto` (inclusive) pay the same `fee`. `upto: null` is the last bracket,
   without an upper bound. If there is no such bracket, the arbiter does not take a deal above the last bound.
2. **Brackets are no narrower than ×2.** Each bound is at least twice the previous one, the fee does not decrease, and
   there are no more than 16 brackets. Narrow brackets would give away the amount again, so this is a protocol rule, not
   advice. Wider is better: they SHOULD be an order of magnitude apart.
3. **The fee gives away only the bracket.** A party sees that the deal amount is somewhere between 10 000 and 100 000,
   but not the amount itself.
4. **The requester checks.** It knows the amount and compares the fee with the tariff. The other parties
   check only that the fee is no higher than their cap — they do not need the amount for that.
5. **The insurer still uses a percentage.** Its premium is sealed for the buyer and the insured party,
   who know the coverage anyway; there is no leak. In the core the percentage tariff is `PercentTariff` /
   `percentFee`, the arbiter's tariff is `ArbiterTariff` / `tariffFee` / `tariffErrors`.

## Consequences
- A small deal in a wide bracket pays a higher percentage, a large one a lower. That is the price of
  privacy; the arbiter chooses the bounds and fees, and the parties filter out expensive ones with a cap.
- A quote from an arbiter for an amount above the tariff is a refusal: such an arbiter is left out of the filtering.
- One thing remains open: how many people are in each bracket is visible from many deals of one arbiter — but
  that is statistics, not the amount of a specific deal.

## Rejected
- A percentage of the amount — gives away the amount.
- One fee for all deals — cheap deals pay exorbitantly, expensive ones pay pennies; the arbiter leaves
  the expensive ones.
- A zero-knowledge proof "the fee follows the tariff for the committed amount" — possibly
  later; brackets are simpler and already close the leak for the parties.
