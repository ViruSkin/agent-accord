# 0064. Hidden review: a ticket from a closed deal and a proof without the deal number

- Status: accepted
- Date: 2026-12-08
- Extends: [0053](0053-anonymous-review.md), [0060](0060-person-circuit.md)

## Context
An anonymous review (ADR 0053) is signed with a one-time role key and carries a certificate of the deal. Outsiders will
not learn the author, but the one being reviewed will: they were in that deal themselves and know the other side. So a
person will not write an honest bad review of the neighbourhood shop, or of a repairman they will have to call again.
What is needed is a proof of "I am a party to one of the closed deals with them" without saying which one.

## Decision
1. **Ticket.** After closing a deal, a party submits a `review.ticket` transaction to the network, signed with the key of
   its role. The network checks that the escrow is closed and that the one being reviewed linked themselves to the key
   of their role (the deal key binding from their quote). A leaf `H([H(secret), 0])` goes into that participant's tree;
   all past roots of the tree are remembered. One role, one ticket per deal.
2. **The review** `accord.review.hidden { subject, rating, text, ticket }` is signed with a fresh one-time key. `ticket`
   is a proof using the **same `person` circuit** (ADR 0060): a leaf in the tree with this root, the tag `nf = H(secret,
   participant scope)`, and `msg`, a hash of the text, the rating, the participant and the record's key. No new circuit is
   needed: a ticket leaf has the same form as a list leaf, only the tree is different. The root is confirmed by the
   state leaf `["ticket_root", participant, root]`.
3. **One ticket, one vote**; the latest review for a tag applies. The default calculation keeps them separate
   (`hidden`).
4. **Block header.** A state leaf proof used to carry the whole block, transactions included. They could contain the
   ticket just submitted, along with the deal, which would reveal the author. Now the block id is a hash of the
   **header**, which has a hash of the transactions in place of the transactions, and `/proof` returns the header. This
   closes the same leak for the person tag. The network's test vectors were regenerated.
5. **Time.** The ticket is submitted on closing, the review is written later. The agent does not write a hidden review
   while the tree has fewer than three tickets (`minSet`).

## Consequences
- Nobody knows the author, including the one being reviewed. All that is visible is that it was written by a party to
  one of their closed deals who submitted a ticket.
- A hidden review cannot be matched with a named or anonymous review of the same deal. So a party that wrote both counts
  twice, and the agent counts hidden reviews separately.
- The network publicly knows that a participant's deal closed and one of the parties submitted a ticket. The network
  knows neither amounts nor people: role keys are one-time.
- The proof uses UltraHonk (elliptic curves). A post-quantum replacement is a general open question for the network's
  proofs.
- Changing the definition of the block id is a change of the network format. The stage is a concept, there is no network
  in transaction.

## Alternatives considered
- **A ring signature with the role keys of all deals with the participant.** The size grows with the number of deals,
  and post-quantum ring signatures are still large. Rejected.
- **A tree of all closed deals in the network, without the participant in the leaf.** Then the link between the deal and
  the participant must also be proven in the circuit, and that is a new circuit. Rejected: a tree per participant is
  simpler, and the `person` circuit can be used unchanged.
- **Returning the whole block in the proof.** This leaks the block's transactions; rejected (item 4).
