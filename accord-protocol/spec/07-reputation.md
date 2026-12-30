# 07. Reputation

## Purpose
How participants form an opinion of each other without a central rating.

## Closure certificate (v1, Accord Network)
When a deal's shielded escrow closes (section 05), a closure appears in the network state:
`{ v: 1, chain, agreement, keys, refunded, disputed, ruled, settled_by_agreement, forfeit, appealed?, closed_at }`.
- `keys` — the **one-time role keys** of this deal, not the parties' dids.
- **There are no amounts, prices, goods or address in the certificate.** It proves that the deal took place and how it
  ended.
- `appealed` — the key of the arbiter whose ruling was replaced on appeal (section 06 §Appeal); absent if there was no appeal or the first ruling stands.
- `disputed`, `settled_by_agreement` — by the events from the plan (`dispute_event`, `settlement_event`).
- `ruled` — whether there was an arbiter's ruling. `forfeit` — the roles that lost the dispute: their deposit went to
  the arbiter's fee.
- `unpaid` — only if the ruling has it: the losing roles that had not secured what they must pay (section 06 §Claim).

The **certificate** is the closure and the validators' signatures: `{ closure, sigs: [{ validator, sig }] }`, signature
`"accord/closure/v1\n"` ‖ JCS(closure). Each validator signs the closure itself when the deal
has closed, and sends the signature to the other validators. A party gets the certificate from a network node
(`/closure?id=`). The certificate is valid if it is signed by **more than 2/3 of the validators** of a trusted network.
Whom to trust is up to each: a list `{ chain, validators }`.

## Review (v1)
- A review is a **record in the author's journal** (section 02) of type `accord.review`:
  `{ subject, role, agreement, rating: 1–5, text, closure, link, author_proof }`.
  - `closure` — the closure certificate;
  - `link` — that by which the subject of the review **itself** linked itself to its role key: its quote with
    a deal key (`deal_key`, signed by it) or its offer (`payment.keys`, signed by it);
  - `author_proof` — the author's role and a signature **with the key of that role** in the deal over
    `"accord/review-author/v1\n"` ‖ JCS(`{ agreement, author, subject, role }`).
- A review is valid if:
  - the certificate is signed by the validators of a trusted network and is about the same deal;
  - the key of role `role` in the certificate is the one to which `subject` linked itself;
  - the author signed with the key of another role from the certificate — so it was a party to the deal;
  - the author is not writing about itself.

  There can be no review without a real deal, and an outsider cannot pass itself off as a party.
- What a review reveals: the certificate (without amounts) and the quote of the subject. The sensitive parts
  of the quote are sealed (section 04).
- For one deal, the author's **latest** review of a given participant is in force: a review can be
  revised but not multiplied.
- **Anonymous review.** The author MAY sign the review not with its did but with the one-time key of its role in this
  deal: an `accord.review` record with `author` = the role key from the certificate (`seq` 0, a revision is the next
  record of the same key); it is not written to the author's journal, and the same key sends it to the indexer. `link`
  is a **deal key binding** `{ issuer, deal_key, sig }` from the subject's quote (section 04): a quote and an offer name
  the author, so they MUST NOT be put in an anonymous review. The verification is the same; the `author_proof` signature
  is by the same key.
  - What it reveals: the certificate (roles are one-time keys) and the deal. One person's reviews of different deals are
    signed with different keys — they cannot be linked to each other or to the person.
  - Who still knows the author: the subject of the review — it knows with whom this deal was. To hide the author from
    the subject too, see §Hidden review.
  - One vote per party to the deal: a named and an anonymous review of one role about the same participant count as one,
    the latest is in force (`created_at`).
- **Person's vote.** A review MAY carry `person = { proof, inputs, members }` — a person tag: a proof under the
  `person` circuit (section 12 §Person tag, ADR 0060) that the author is on the network's roll of people
  (section 12 §Roll of people).
  - `inputs.scope` = 2^40 + (the first 5 bytes of SHA-256(`"accord/review-person/v1\n"` ‖ subject) as a BE number) mod
    2^40 — the participant's scope; `inputs.nf` = H([secret, scope], PERSON) — the **person tag** for this participant.
    There is no counter: one person has exactly one tag per participant;
  - `inputs.msg` = the field from JCS(`{ v: 2, kind: "review-person", agreement, subject, role, by }`), where `by` is
    the author's role (`author_proof.role`): the tag cannot be moved to another review, including a review by the other
    party to the same deal;
  - `members` — `{ block, commit, proof }` from a network node (`/proof?key=["people"]`): the block header is signed by
    a quorum of the trusted validators of this certificate's network, the `people` leaf matches the state root and
    names `inputs.root` (the current one or one of those in force). The block MUST be no earlier than the closing of the
    deal (`block.time ≥ closure.closed_at`): a passport revoked before the closing gives no vote under a former root.
  - Calculation: one person has **one vote** on a given participant — their latest review, however many deals there were
    (`people`, `people_rating` in `computeReputation`). Tags for different participants cannot be linked to each other
    or to the person; a named and an anonymous review by one person give one tag.
- **Hidden review** (ADR 0064) — the deal is not named, and even the subject of the review does not know the author.
  - **Ticket.** Having closed a deal, a party enters a ticket into the network (section 12 §Review tickets): a leaf
    `H([H(secret), 0])` in the tree of the subject of the review. The network checks that the deal is closed and that
    the subject linked itself to its role key. The ticket SHOULD be entered when the deal closes and the review written
    later: the more tickets there are in the tree by the time of the review, the less it reveals about the author. An
    implementation SHOULD NOT write a hidden review while the tree has fewer than three tickets.
  - **The record** `accord.review.hidden { subject, rating: 1–5, text, ticket }` is signed with a **fresh one-time key**
    (`seq` 0); it is not written to the author's journal, and the same key sends it to the indexer.
  - `ticket = { proof, inputs, tree }` — a proof under the `person` circuit (section 12 §Person tag) over the ticket
    tree: `inputs.scope` = 2^41 + (the first 5 bytes of SHA-256(`"accord/review-hidden/v1\n"` ‖ subject) as a BE number)
    mod 2^40; `inputs.nf` = H([secret, scope], PERSON) — the **ticket tag**; `inputs.msg` = the field from
    JCS(`{ v: 1, kind: "review-hidden", subject, rating, text, author }`), where `author` is the key that signed the
    record: the proof cannot be moved to another text or under another key.
  - `tree = { block, commit, proof }` from a network node (`/proof?key=["ticket_root", subject, root]`): the block
    header, the decision by a quorum of validators of a trusted network, and a state leaf — `inputs.root` was a root of
    the participant's ticket tree.
  - Verification: everything listed and the proof itself; the record's author is not `subject`. One ticket is one vote:
    the latest review per tag is in force (`created_at`). The default calculation keeps them separate:
    `hidden { reviews, rating }`.
  - What no one can see: which deal and whose. What is visible: that the review was written by a party to one of the
    deals with the participant that entered a ticket. A hidden review cannot be merged with a named or anonymous review
    of the same deal — it gives no way to link them, so a party that wrote both weighs twice; an agent may count hidden
    ones separately.
- **Where it is stored.** The original is in the author's journal (an anonymous one is at the indexers and with the
  author). Indexers accept copies (`indexer.review` `{ record }`, sent by the author) and serve them on request
  (`indexer.reviews` `{ subject }`) and by subscription: `indexer.reviews.watch { subject }` →
  `indexer.reviews.push { subject, reviews }` — past ones immediately, new ones at the moment of acceptance. An agent
  following a participant recalculates reputation on an event, not by polling. The indexer MUST verify the review in the
  same way, with its own list of trusted networks. Neither the participant a review is about nor the indexer can delete
  someone else's review.

## Lost claims (ADR 0138)
- A review with `role: "respondent"` is about the side a claim was made against (section 06 §Claim). The claim has no signature of that side, so besides the usual checks the review is valid only if:
  - the certificate has `ruled: true`;
  - `link` is the respondent's quote from the first deal (its `deal_key` is `keys.respondent`);
  - `arbiter` — the quote of the arbiter that ruled (its `deal_key` is `keys.arbiter`), and the arbiter is on the list `arbiters` in `link`: the respondent had agreed to it.
- Such a review names its author: the quote is addressed to them.
- Claims are counted separately and do not change the rating and the shares of deals: `claims { ruled, lost, unpaid }` by the closures — `lost` with `respondent` in `forfeit`, `unpaid` with it in `unpaid`.

## Calculating reputation
- **Each agent calculates reputation itself**: the protocol defines the format of reviews and certificates, but not
  the formula.
- The default calculation (`computeReputation` in `accord-core`):
  - the number of deals with reviews and the average rating;
  - the number of distinct people and the "one person, one vote" rating (by verified person tags);
  - the shares of deals with a dispute, with a refund and with an arbiter's ruling;
  - ratings by role.
- **Trust circle** (`circle`, if the agent passed one) — reviews by people from the circle, their average, and an
  overall rating in which their vote weighs `weight` (5 by default) — §Trust circle.
- **For an arbiter** — the share of cases with a ruling in which no performer lost (by `forfeit`):
  1 — always for the shop and the carrier, 0 — always against. From this figure the agent decides for itself whether to
  trust the arbiter.

## Trust circle (ADR 0059)
Against collusion of real people each agent has its own answer: people the person knows personally weigh more than
strangers.
- **The circle** is a list of people (did and the address of their journal) that the person gave to their agent. It is
  kept only by the agent and is not published anywhere.
- A **named review** by a person from the circle is recognized by the agent from the record's author.
- An **anonymous review** is recognized by a **mark** in its author's journal: a private record `accord.review.claim`
  `{ review, subject, proof }` with `visibility: { to: <the author's circle> }` (section 02 §Private records). `review`
  is the signature of the review; `proof` is a signature by the same one-time role key that signed the review over
  `"accord/review-claim/v1\n"` ‖ JCS(`{ review, by }`), where `by` is the did of the journal's author. The agent MUST
  accept a mark only if `proof` verifies with the key of the review's author for the did of the journal the mark is in:
  no one can call someone else's review their own — they do not have the role key from that deal.
- The author writes the mark at the moment of the review (they MAY decline). Everyone else sees only a redacted record
  in their journal; mirrors store it as a sealed copy for the addressees (section 13), so the circle learns of it even
  when the author is offline.
- The agent receives marks by subscribing to the journals of its circle and recalculates reputation on an event, without
  polling.
- The price: a person from the circle learns with whom and on which deal the anonymous review was — the person chooses
  this trust themselves.
- The default calculation: `circle { reviews, rating, weighted_rating, weight }`; an agent may change the formula.

## Open questions
- Rating manipulation: a person's vote (§Person's vote) reduces it to the number of real people; collusion of people is
  weighed by the agent with its trust circle (§Trust circle).
- A node keeps the validators' signatures under a certificate in memory: after a restart a validator signs
  again on request, and the others when the deal closes on their side.
