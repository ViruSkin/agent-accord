# 0046. Appeal of refusal in government services

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0039](0039-domain-gov.md) (government services)

## Context
The tax authority refused a certificate: "no entry data". The person knows the data exists and wants to appeal. But
under the previous plan a refusal immediately returned the fee and closed the application. There was nothing left to
appeal. The person would have to apply again and wait again.

## Decision
1. **The court is a role in the application from the very start.** By law it is known in advance, as are the terms. The
   agency names its court, the court states its rules in the quote, and the agent checks the court's passport.
2. **A refusal does not close the application at once.** The fee is returned when the appeal period has passed without
   an appeal. An appeal is a fact in the network, and it stops the refund.
3. **The court's decision is a fact:** the refusal stands (the fee goes back) or is overturned (the agency issues the
   document on the network event, within the execution term). If the agency did not issue it or the court did not decide
   in time, the fee goes back and the failure stays in the network forever.
4. This is not a commerce arbiter: the court does not divide money and takes no fee. It decides who is right under the
   law. The money follows the plan by itself.

## Consequences
- The core did not change.
- Deferred: a fee for the appeal, appealing a document revocation, revocation by court decision (warrant, section 11).
