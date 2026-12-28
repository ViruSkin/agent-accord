# 0036. The "contract works" sphere and the general rule of stages

- Status: accepted as a direction
- Date: 2026-12-04
- Amended: 2026-12-16 — long works: more than 4 stages, continued by a line move (ADR 0094), with a warranty and earnest money
- Closes an open question: partial fulfillment and settlement in stages (spec 05)

## Context
In all previous spheres a deal is a single action: sold, delivered, handed out and taken back. Work under a contract
(home repairs, development, design, translation) is done in parts, and any part may fail to satisfy the client.
Known abuses:
- prepayment for the whole job, and after the first part the contractor disappears;
- the client does not pay for what was delivered, citing unspecified flaws "in general";
- the result is swapped: one thing is shown, another is delivered;
- work that must not be done without a permit (electrical, gas) is taken on by a person without one.

The core already allowed several payouts with different conditions, but there was no general rule of stages.

## Decision
1. **The "contract works" sphere, profile `works/v0`** (`accord-protocol/spec/domains/works`): a home repairer and
   remote work are one sphere; the only difference is what confirms the result (photos or files).
2. **The general rule of stages is in the core** (spec 05 §Stages); the profile only sets the names of facts and the
   deadlines:
   - each stage is its own payout to the contractor; payment for all stages is locked at once when ordering;
   - a stage is paid when the client has accepted it, or stayed silent for the review period after delivery, if there is
     no dispute;
   - an undelivered stage is cancelled if the work was stopped (by either party) or if this or an earlier undelivered
     stage is overdue; a stop does not cancel a delivered stage — one cannot "change one's mind" after delivery;
   - a dispute freezes everything not yet paid out; there is one arbiter's ruling per deal, and it assigns an amount to
     every unpaid stage (no amount means 0); paid stages are final. One ruling per deal is the same rule as in the other
     spheres (spec 06): disputes over different stages are resolved together, because after a dispute the whole job is
     usually in question.
3. **Stage act**: a description, hashes of the photos and files of the result. The act's hash is in the delivery fact
   and in the acceptance fact. A result file is identified as a storage file (a digest, spec 13). The client's agent
   accepts a stage only if the contractor's act is the one submitted to the network and every file matches the act.
4. **A permit for the work** is a claim in the contractor's passport (`permit_electric`, `permit_gas`). A contractor
   without the permit does not take such work, and the client's agent checks the permit against the passport in the quote.
5. **The arbiter is mandatory**, drawn by lot from the common ones; the contractor puts up a guarantee of the arbiter's
   fee at once, the client does so when opening a dispute; the loser pays.
6. **Up to 4 stages** in v0: the payer locks its payouts with one shielded escrow transaction (up to 4 lines).

## Consequences
- The rule of stages also suits other spheres (long rentals, a course of treatment) without changes to the core.
- Deferred: changing the estimate in the course of the work (a new agreement), the client's materials, a warranty period
  after delivery, more than 4 stages (several locks), a gateway for AI in this sphere.
