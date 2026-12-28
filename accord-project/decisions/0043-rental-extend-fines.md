# 0043. Rental extension and post-return fines in vehicle rental

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0013](0013-domain-rental.md) (bike and car rental)

## Context
A person took a scooter for a day and then decided to stay two more. Going back to return it and rent it again is
inconvenient. But without an extension the plan considers the vehicle not returned after a day and gives the whole
deposit to the owner. The second case: a week after the return the owner receives a fine from a traffic camera. By then
the deposit would already have gone back to the renter. And the renter needs to make sure that the fine is real and not
invented by the rental shop.

## Decision
1. **An extension is a joint fact `extended { until }`.** The cap is set in the quote (`plan.extend_ms`). With it the
   "no return" condition is: the original term has passed and there is no joint fact, or the extended term has passed.
   The owner signs the fact only if the vehicle is free and the deposit covers the extra days. The charge for them is
   `overtime` from the return act, from the deposit. No new lock is needed.
2. **A fine is a `fine` fact with the digest of the authority's document**, within the claim period. The deposit waits.
   The renter checks the document themselves: the signer is an organization with `traffic_authority` from a verifier,
   the number plate, the time within the rental period. Admission is `fine_settled` with a hidden amount. If it is not
   admitted, there is a dispute, and the arbiter decides.
3. The right to issue fines is a claim in the organization's passport from a verifier. The agent trusts the authority's
   signature, not the rental shop's word.

## Consequences
- The core did not change: everything rests on the condition language and the documents of section 09.
- Deferred: a fine larger than the deposit, several fines for one rental, delivery to the customer, insurance beyond the
  deposit.
