# 0170. Insurance

- Status: accepted
- Date: 2026-12-31
- Extends: [0169](0169-reserve-behind-promises.md), [0112](0112-common-facts-and-travel.md)

## Context
Insurance existed only as a part of another deal, with the whole cover locked. An ordinary policy — a car, a home, a trip — lasts for months, and the insured mostly has to prove, wait and argue.

## Decision
1. **The policy says beforehand whose word decides**: a fact posted by somebody independent, or a document of an independent assessor. Not the insurer's opinion.
2. **The sum follows from the rules.** Both sides count it the same way, so there is nothing to negotiate.
3. **A posted fact is paid by itself.** The agent claims it at that very moment; the person learns that the money has come.
4. **The premium is locked at once and paid period by period.** Whoever gives the policy up gets the rest back.
5. **The insurer has a reserve** and cannot sell more than it bears.
6. **A refusal is not the end.** In a dispute the insurer puts up the money first; the arbiter names the sum. An unpaid ruling is taken from the reserve.

## Consequences
- The document of an assessor names one policy: the same damage cannot be paid twice by it.
- The insurer still decides whom to insure and at what price.
- There is one dispute for a policy, and its ruling ends the policy.

## Rejected
- Cover locked in full, as for a parcel: good for a week, impossible for a year.
- Paying a claim by a deposit into the policy itself: a payout is made once, and there may be several claims.

## Deferred
- Several insurers of one thing, recourse against whoever is guilty, a policy for somebody else, liability insurance.
