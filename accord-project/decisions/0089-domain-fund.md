# 0089. The "fundraising" sphere: a network group by amount

- Status: accepted as a direction
- Date: 2026-12-16
- Amended: 2026-12-16 — pledge amounts are hidden from the network: a proof of the group's sum (items 1–3); batches
  (item 4); withdrawal deadline (item 3); post-campaign award (item 6, ADR 0094)
- Extends: [0088](0088-domain-tours.md) (threshold group), [0087](0087-domain-exchange.md) (hidden condition)

## Context
An "all or nothing" campaign — for school equipment, restoring a reef, publishing a book — makes sense only if the goal
is reached by the deadline. Today a platform collects the money: it holds it, decides itself whether the goal was
reached, takes a percentage, and the participant takes its word for it.

A threshold group (ADR 0088) counts deals. Here the threshold is an amount, and the network does not see the amount of a
line.

## Decision
1. **A group by amount is in the network core** (spec 12 §Groups). `group.open` with `target` and `currency`. The
   participant locks the pledge with a hidden condition (ADR 0087) `cond = H(min, currency, salt)`: the lock proof shows
   that the lines are in this currency and no less than `min`. Only the organizer knows the amount and the salt (from
   the terms of the deal).
2. **The network does not see amounts.** When the admitted pledges reach the target, the organizer sends `group.sum`, a
   proof (the `groupsum` circuit, up to 32 pledges) that these deals' conditions are in the campaign's currency and the
   sum of their `min` is no less than the target. The network compares the hashes with its records and verifies the
   proof. It learns only that "the target is reached" — neither the pledge amounts nor the total collected.
3. **A withdrawal before the decision** invalidates a proof that included the pledge; on the event the organizer builds
   a new one from the rest. Overstating is impossible: a proof below the target cannot be built, and a foreign amount
   does not match the lock hash. The organizer can refuse to admit an honest pledge; then it does not count and comes
   back by itself. A withdrawal returns the pledge only until `withdraw_until` (earlier than the decision): otherwise a
   withdrawal in the last block would wreck the campaign, as the organizer would not have time to prove it again. This
   is a plan condition (`not time`), not a new network mechanism.
4. **More than 32 pledges go in batches.** Each batch of up to 32 pledges proves "no less than the batch threshold"; the
   target is reached if the sum of the thresholds of valid batches is no less than the target. The organizer divides the
   target between batches in proportion to their sums, and the network sees only this division. A withdrawal invalidates
   only the pledge's own batch. No new circuit is needed.
5. **The "fundraising" sphere, profile `fund/v0`** (`accord-protocol/spec/domains/fund`). Roles: participant (payer) and
   organizer (an organization with a passport in the network). One pledge is one deal. If the target is reached,
   everyone's payout goes to the organizer; if not, everyone gets their money back; before the decision a participant
   can back out. There is no arbiter.

6. **Post-campaign award** (`campaign.award`). The organizer chooses the contractor once the target is reached; with the
   `award` fact it names, in every pledge deal, one common contract between the campaign and the contractor (the network
   gets only the hash of the destination, the participant gets the contract and the contractor encrypted; the move is
   hidden, ADR 0095). The participant's agent checks the contractor's passport and the contract against the profile and
   moves the pledge there (line move, ADR 0094): the money goes from the participants straight to the contractor when
   the organizer has accepted the work; if it was not accepted by the deadline, it goes back to the participant. If no
   contractor was named by the deadline, it goes back. The organizer decides to whom and when, but cannot take the money
   for itself.

## Consequences
- A group threshold can now be by number and by amount — a general mechanism of the core.
