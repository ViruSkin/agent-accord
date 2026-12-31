# 04. Negotiation and agreement

## Purpose
How the parties arrive at a binding agreement. The core does not know what is being sold: the terms
(`terms`) are set by the sphere profile.

## Parties and roles
- An agreement MAY be multi-party. An example is a buyer, a shop and a carrier
  (the `commerce` profile).
- An offer MUST list the roles and the participant in each role. One participant MAY
  hold several roles.
- The set of roles and the meaning of the terms are set by the sphere profile.
- The performer MAY be any participant, including a person's agent without a node of its own: it handles quotes and
  acceptances through the same exchange (`node.quote.request`, `agreement.propose`), answering at its agent's address
  (ADR 0018).

## Quote (v0)
A signed commitment by a node to hold the terms until a deadline, including a reservation.
- Request: `node.quote.request`, the body is per the sphere profile. Response: `node.quote`, body `{ quote }`.
- A quote goes into **one agreement**: the node MUST refuse (`conflict`) an offer with a quote that has already
  gone into another agreement — there is no second deal on one reservation.
- `quote = { v: 0, id, issuer, to, profile, request, terms, issued_at, expires_at, sig }`.
  Signature: `"accord/quote/v0\n"` ‖ JCS(without `sig`). `to` is whom it was issued to: a quote cannot be passed
  to someone else.
- If the terms contain a deal key `deal_key`, the node MUST add `deal_key_proof` to the terms — a signature over
  `"accord/deal-key/v2\n"` ‖ JCS(`{ deal_key, issuer, at }`): "this key is mine", without the addressee or the terms. It
  links a party to its role key without revealing whom the quote was for (section 07 §Anonymous review).

## Offer (v0)
`offer = { v: 0, id, author, profile, roles: { role: did }, terms, quotes: [quotes], created_at, expires_at,
principals?, sig }`. Signature: `"accord/offer/v0\n"` ‖ JCS(without `sig`).
- `principals` — the roles the author holds for someone else (§Deal by power of attorney); without a power of attorney
  the field is absent.
- The author MUST hold one of the roles. Its signature on the offer is its acceptance.
- `quotes` — the full quotes on which the offer is built. Each MUST be
  issued to the author (`to` = `author`), come from a party to the agreement and be valid at
  the moment `created_at`. This makes the agreement self-contained: nothing needs to be requested
  to verify it.
- **The identifier** of the offer and of the future agreement is the hashId of the signed offer.

## Acceptance and agreement (v0)
- `acceptance = { v: 0, offer: <offer id>, party, accepted_at, principal?, sig }`; `principal` — the party
  accepts as a representative (§Deal by power of attorney). Signature:
  `"accord/acceptance/v0\n"` ‖ JCS(without `sig`).
- **An agreement** = `{ offer, acceptances }`. It is concluded when all participants other than the author have
  signed an acceptance and each acceptance was given before the offer's `expires_at` and not before its `created_at`.
- **Late conclusion.** `accepted_at` is the word of whoever accepts. A party that receives `agreement.complete`, and the network
  that opens the escrow, MUST compare `expires_at` with their own clock (the network — with the block time) and refuse
  (`expired`) if more than 10 minutes have passed since it. Otherwise a party could hold an offer for weeks and accept it
  backdated when the price suits it.
- One party's acceptance means nothing until all have signed.

## Message exchange (v0)
1. The author sends each party `agreement.propose` `{ offer }`.
2. The party checks the offer and its own quotes in it: whether it issued them and whether they
   have expired. Then the terms, per the profile. Response: `agreement.accept` `{ acceptance }` or
   an error with a reason. The same offer again (lost connection) gives the same acceptance; a repeat does not change a
   concluded deal.
3. If all have accepted, the author sends each party `agreement.complete` `{ agreement }`.
   The response is `agreement.stored`. If anyone refused, there is no agreement, and `complete` is not
   sent out.

**A deal opened in the network is concluded.** If a party has accepted and the deal opens in the network under exactly the agreed plan and
keys, the party MUST treat the agreement as concluded, even if the author never sent it the full set of acceptances. The moment of
conclusion is then the time of the block that opened the deal.

**Payment deadline.** A quote MAY carry `pay_by` in its terms: until when the payment has to be locked in the network. If the deal is not in
the network by then, the issuer of the quote MAY release what it has reserved, and it is not obliged to fulfil a deal opened later. An
agent MUST NOT lock money after the earliest `pay_by` of the offer's quotes.

## Comparing terms
Terms, plans, keys and addresses are compared as data: by their canonical form (JCS). The order of fields in a message means nothing, and a party MUST NOT refuse because of it.

## Private terms — sealed data (v1)
Some of the terms are not visible to all parties (for example, the exact address is only for the carrier).
Such a part is put in `terms` in sealed form:
`{ v: 1, alg: "x25519-mlkem1024-hkdf-sha256-aes256gcm", recipients: [{ to, epk, kct, nonce, key }], nonce, ct, commit }`.
- **Commitment.** `commit` = SHA-256(`"accord/sealed-commit/v1\n"` ‖ content key ‖ SHA-256(contents)), base64url. Whoever opened the
  data MUST check it. All recipients have thus been given the same thing under the signature, and a recipient whose capsule
  does not open MAY be shown the content key by another one (for example, an arbiter by a party) and be sure that these are
  the signed terms.
- The contents are the JCS of the value. The content key is random, AES-256-GCM. For each recipient it is wrapped (`nonce`, `key`), also by AES-256-GCM, with a key from
  the hybrid X25519 + ML-KEM-1024 agreement (spec 01 §Key agreement, purpose `sealed`). In both operations the AAD is `accord/sealed/v1`.
- The offer's signature covers the sealed data. It cannot be substituted unnoticed.
- **Hidden recipients.** `to` MAY be absent in all capsules — then whoever stores the ciphertext does not know whom it
  is for; the order of the capsules is random. The recipient tries to open each capsule with its own key (someone else's
  will not open: the agreement key is bound to the recipient's did, so AES-GCM will not verify). This is how storage
  holds copies of private records (section 13). The number of capsules gives away only the number of recipients.

## Who sees what: to each party its own part (v0.1, direction)
Status: accepted (ADR 0009). In the examples the sealed parts are the address, the contents and prices, `total_max`, the
deal amount in the arbiter's quote, and the insurer's coverage and premium; payout amounts are in the hidden lines of
shielded escrow (section 12).

**The rule.** A party sees only what it needs for its own obligations and its own payout.
Everything else lies in the terms sealed for those who need it. Who needs what in a
particular sphere is set by the sphere profile.

- **Quote.** The node seals the sensitive part of its quote (contents, prices)
  for the one it issued the quote to (`to`) and for itself. What stays open is the part that
  other parties must check (for example, the parcel). The node's signature covers both the open
  and the sealed part.
- **Offer.** The author seals each part of the terms for the roles that need
  it: the address for the carrier, a payment plan line for the payer and the payee (section 05).
- **Verification.** A party verifies the signatures over the whole offer, its own quote, the open
  parts and whatever is sealed for it. It does not read parts sealed for others, but they cannot be
  substituted: the signature covers them.
- **Disclosure to the arbiter.** In a dispute a party gives the arbiter the content key of the relevant
  sealed part. The arbiter decrypts the ciphertext that lies under the agreement's
  signature, so what is disclosed cannot be forged. Only what relates to the dispute is
  disclosed. How — section 06 §Disclosure to the arbiter.

## Composite order (v0, ADR 0038)
An order from several performers at once (two kitchens and a courier, a shop and delivery) is **one agreement** with all
the parties and one payment lock, with a line for each party. Atomicity comes from **confirmation**:
- Each performer, having checked its line, confirms the order with an `accepted` fact from its role.
- The order **is on** when the network has `accepted` from all performers. The network sets the order of facts, so all
  parties see the same thing: whether the order is on or not. A performer MUST NOT start fulfillment (cooking,
  transporting, reserving) before that moment — it learns of it from a network event, not by polling.
- If not all have confirmed by the confirmation deadline — `refund_all`: the money goes back to the payer in full, and
  no one has started anything.
- After confirmation the parts live separately: a part not fulfilled by its deadline is canceled (`cancel` of its
  payout), the rest are fulfilled. Full atomicity after fulfillment has begun is impossible: what has been cooked cannot
  be "rolled back", so the boundary is the confirmation.
- A profile SHOULD build the plan like this: `refund_all: all[deadline, not all[accepted from each]]`, and each part has
  its own payout with its own `cancel`.
- An example is the `food/v0` profile (`domains/food`).

## Deal by power of attorney (v0, ADR 0096)
A person or organization concludes a deal for someone else: a parent for a child, a guardian for an elderly person, a
son for his mother at her request.
- **A power of attorney** is a holder document (section 09 §Holder documents) of kind `accord.power`. The holder
  (`holder`) is the representative. The fields (all are disclosed):
  - `principal` — the principal's did;
  - `basis` — `consent` (signed by the principal) or `law` (appointed by an authority: guardianship service, court,
    birth registry);
  - `profiles` — names of sphere profiles without a version, `roles` — roles; `"*"` means any;
  - the term is the document's `expires_at`.
- **In the offer** — `principals: { role: { principal, power } }`, where `power` is a presentation of the power of
  attorney `{ document, disclosures, signers }`. The role MUST be a role of the author, and the document must be issued
  to the author. The right to sign is not transferred: the party to the deal is the representative, with its own keys
  and money; the agreement names whom it was concluded for.
- **Verification.** A party that receives such an offer MUST check each power of attorney before accepting:
  - the document and the signers' passports — against its own trust view (section 09);
  - `consent` — `principal` is among the signers; `law` — among the signers is someone the verifying party trusts
    to appoint representatives (by the claims of their passport; whom exactly is decided by the sphere's rules or the
    verifying party);
  - the offer's profile and the role are within the limits, the term has not expired;
  - there is no revocation — by a one-off request to the network at the time of the check (`/revocations`, section 12).

  A party that does not check powers of attorney MUST refuse such an offer.
- **Revocation** — `document.revoke` from a signer (section 09 §Holder documents). Deals concluded before the revocation
  remain in force.
- **The result of the deal** belongs to the principal: the sphere profile makes out the document issued by the performer
  to a key given by the principal, and hands it to the principal at their request (`accord.document.fetch`).
- **The principal's money.** The representative pays with its own money or from an allowance: an amount that the
  principal has placed in the network in the representative's name and that the representative spends only by moving it
  into deals (section 12 §Spending by power of attorney, ADR 0097); refunds and the remainder go to the principal.
  `pay_to` of the representative's role MUST be the address of the payer in the line of the allowance (ADR 0149): the principal's own or that of their joint purse. The line has no `view`: the
  representative takes the full address with the same `did` and `owner` from the power of attorney or the permission.
- **On the responding side** (ADR 0098) — in the acceptance: `principal: { principal, power }`, for all roles of that
  party in the offer; the document MUST be issued to it. The acceptance signature covers it. Before `agreement.complete`
  the author MUST check the power of attorney in the same way (for each role of the party); an author that does not
  check powers of attorney MUST treat such an acceptance as a refusal. If the party named the principal in advance (for
  example, in a quote), an acceptance in another name or without a power of attorney is also a refusal. The profile
  directs the money for the deal to the principal: the payout address in the quote is the principal's.
- **Payout address.** A payout address in the deal that contradicts the power of attorney is a refusal.
- Who acts for whom in a concluded agreement is given by the offer's `principals` and the acceptances' `principal`.

### What the principal is told (ADR 0148)
- When a deal has been paid for from an allowance (section 12), the representative MUST tell the principal: `power.deal { sealed }`, sealed for the principal:
  `{ agreement, opened, urls, key }`. `opened` — the content keys of the sealed parts the representative can open, by their `commit`; `urls` — the addresses of the sides; `key` — the present secret and the
  history of the key of the principal's role in the deal, in the form given to staff (section 01 §Organization staff). It repeats with growing pauses until it gets through. The reply is `power.deal { ok }`.
- The principal's address comes with the power of attorney, outside the document.
- The principal MUST check: the agreement is signed by all; a role held by the sender names the principal; `pay_to` of this role is an address of the principal or of their joint purse; the key is the one of this role;
  the power of attorney is one the principal has given, or the principal's money is in the deal. It opens a sealed part only if it fits its `commit`.
- A claim (section 06 §Claim) that the representative makes about such a deal is told in the same way, without `key`.
- The principal's agent SHOULD show the deals an allowance was spent into (`moves` of the `spend` facts) that nobody has told about.
- **The principal acts themselves.** Whoever serves a side after the deal — a return, a claim — MUST accept the principal of the side like the side itself. The money still goes only to the address in the deal.

### The principal acts (ADR 0152)
- With the `key` from `power.deal` the principal MAY sign in the open deal everything the role can: facts, a deposit, a settlement, a meeting. For the network and for the other sides these are the
  steps of the role. The representative MAY go on acting too.
- The principal MUST NOT replace the key of the role (section 12, `keys.rotate`): the next secret is the representative's.

### Acting by the key of the role (ADR 0150)
- Whoever is not named in a deal but holds the key of a role in it MAY act for this role after the deal is over, and before the arbiter of an open one, under their own did, by showing
  `acting` — a signature by that key over `"accord/acting/v1\n" ‖ JCS({ deal, did })`, `did` — the one who acts. Whoever serves a side after the deal MUST accept them like the side itself, if the
  signature is by the key named in `payment.keys` and `did` is the sender. The money still goes only to the address in the deal.
- In an open deal the holder of the key MAY sign everything the role can, as in §The principal acts, and MUST NOT replace it. While the deal is open, the key MUST NOT be handed to a member of a joint
  purse unless they decide in it and could have paid the sum alone by its rules (section 01, ADR 0154).

## Where it is stored
In v0 agreements are stored by each party separately (`data/agreements`). A party MAY refer to an agreement
from its journal with a private record (section 02 §Private records): only the parties can read it.

## Decisions (ADR 0030)
- **Haggling** is done with new quotes: the performer answers with a quote at a counter price (example: the classifieds
  board). The core has no separate message kind for it.
- **Canceling an offer** is its term (`expires_at`): the author sets a short term and, on changing their mind, does not
  extend it. There is no revocation of a signed offer: it cannot be revoked from someone who already has a copy.
- **A reference to the agreement in the parties' journals** is a private record (section 02).
