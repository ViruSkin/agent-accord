# ADR 0081. Purchase credit: the buyer's bank pays part of the price, the pledge is set by the same registration

**Status:** accepted
**Date:** 2026-12-15
**Related:** ADR 0078 (transfer of title), ADR 0080 (pledged item), ADR 0079 (earnest money)

## Context

Flats and cars are bought on credit more often than with one's own money. In real life the bank transfers money to the
seller before registration and hopes that the pledge will be recorded, while the buyer hopes that the bank will pay on
time. The other half — selling a pledged item — is already solved (ADR 0080): the seller's bank gets the debt on the
fact of registration.

## Decision

1. **The buyer's bank is the `creditor` role in the same deal.** There is no separate "loan disbursement" deal.
2. **Part of the seller's price is a separate payout that the bank puts in as a deposit** (`from_deposit: creditor`), on
   the same conditions as the price: handover and registration, silence by the handover deadline, or the arbiter's
   ruling (amount `loan`). If the registry refuses or the deadline passes, the bank gets its money back and the buyer
   gets their part.
3. **The bank puts in the loan as soon as the deal is open.** The seller submits the application to the registry when
   they see both parts of the price on their lines: the buyer's own and the bank's loan. No separate confirmation from
   the bank is needed.
4. **By the same registration the registry sets the pledge of the buyer's bank.** The item is not without a pledge for a
   single minute, and is never pledged without the money going to the seller.
5. **The bank knows what it is lending for:** the buyer brings the quotes of the seller and the registry (the statement
   shows no other parties' encumbrances, except the pledge of the seller's bank, which is paid off under ADR 0080). The
   bank lends no more than its share of the price.
6. **After registration the loan is recorded at the bank as a loan secured by this item.** The item can be resold under
   ADR 0080 by the same mechanism: the rule is closed.

## Consequences

- The bank pays only for an item recorded to the borrower; the seller gets the whole price; the buyer does not hold the
  bank's money.
- The plan has up to 6 payouts (with the payoff of an old pledge).
- The buyer's own part MUST be greater than zero.

## Deferred

- A loan together with earnest money (preliminary agreement + mortgage).
- (repayment schedule, interest, late payment — ADR 0082).
- One bank being both the seller's bank and the buyer's bank in the same deal.
