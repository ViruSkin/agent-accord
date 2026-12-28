# 0057. A person's vote in reputation: a tag based on an anonymous rate limit scheme

- Status: accepted
- Date: 2026-12-05
- Extends: [0053](0053-anonymous-review.md)

## Context
A review is possible only for a real closed deal, but deals are free: two accomplices can run any number of deals and
write as many reviews. With anonymous reviews (ADR 0053) they cannot be linked even by author.

## Decision
1. **A person tag in the review.** The author attaches a proof using the `ratelimit` scheme already working in the
   network (anonymous rate limit, spec 12): "my passport is in the network's list". Instead of a minute it uses the
   "epoch" of the participant being reviewed, and the tag is nf = H(passport secret, participant epoch, k).
2. **One person, one vote on a participant:** in the calculation, the latest review for each tag applies. Tags for
   different participants cannot be linked to each other or to the person; a named and an anonymous review by the same
   person give the same tag.
3. **The list root comes with a state leaf proof** signed by the validator quorum: the check still works years later,
   when the network has long forgotten that root.
4. The tag is optional; the agent sees both the number of deals with reviews and the number of people (`people`,
   `people_rating`).

## Consequences
- Rating inflation is limited by the number of real people (one passport per document), not by the number of deals and
  dids.
- Collusion of real people remains; an agent can weigh reviews by its own trust circle.
- The number `k` is hidden in the proof: by varying it, a person gets up to the passport quota (10 by default) of tags
  for a participant. Closed by ADR 0060: a separate `person` circuit without a number.
- A review with a tag is heavier: a proof and a block with validator signatures.

## Alternatives considered
- **The verifier issues the tag on request.** The verifier would learn whom the person is writing about.
- **Weight by deal amount.** Amounts are hidden, and with no fees a sham deal is still free.
