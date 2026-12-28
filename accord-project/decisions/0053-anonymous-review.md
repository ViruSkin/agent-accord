# 0053. Anonymous review: signed with the role key

- Status: accepted
- Date: 2026-12-05

## Context
A review is a record in the author's journal: their did is linked to every purchase they wrote about. A person who has
reviewed a pharmacy, a clinic and a shop reveals to everyone where they are treated and what they buy.

## Decision
1. **A review may be signed with the one-time key of one's role in the deal** instead of the did. This key is already in
   the closure certificate; a signature with it is what proves that the author was a party. The review is not written to
   the author's journal; it is sent to the indexer by the same key.
2. **Binding the deal key.** A quote names its addressee, so it must not be put into an anonymous review. When signing a
   quote with `deal_key`, the core adds `deal_key_proof`, a "this key is mine" signature without the addressee; the
   review uses it to link the participant to their role.
3. **One vote per side of a deal:** a named and an anonymous review from the same role count as one, and the latest
   applies.

## Consequences
- One person's reviews of different deals cannot be linked to each other or to the person.
- The one being reviewed knows the author (they know whom the deal was with). Hiding it from them too needs a proof of
  membership in the set of closed deals without saying which one; deferred (post-quantum proofs).
- Quotes with a deal key gained the `deal_key_proof` term field (terms are per profile, the quote format did not
  change).

## Alternatives considered
- **A review from a new random did.** Not linked to a deal in any way: unlimited rating inflation.
- **A ring signature over all of a participant's buyers.** It would hide the author from the participant too, but there
  are no post-quantum ring signatures of acceptable size.
