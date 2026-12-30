# 06. Arbitration

## Purpose
How a dispute under an agreement is resolved if the parties disagree.

## The arbiter in the agreement (v0)
- **No arbiter is named in an agreement.** The agreement holds the **lot** — the arbiters all parties agree to. If a dispute opens, the network
  draws one of them (section 12 §Drawing a role, ADR 0122). `offer.roles` MUST NOT contain `arbiter`.
- **An arbiter is optional.** The protocol does not require one. Whether to require one is each party's
  own rule. Without an arbiter a dispute is closed only by an amicable settlement (05, condition `agree`).
- **Each party states its arbiters**: the performing parties in their quotes (`arbiters`, `arbiter_fee_cap`), the author of the offer in the terms
  (`arbiter_pool`, `arbiter_fee_cap`).
- **An arbiter's quote** (profile `arbiter/v0`) is given to the author of the offer: `{ fee, total, tariff, deal_key, url, appeal? }` (`total` is sealed; `appeal` — §Appeal). It is a promise to judge this
  deal if the draw falls on it. An arbiter signs no agreements.
- **The arbiter's fee follows its tariff, by brackets.** The fee in the quote is open: all parties see it
  in order to repeat the screening. So the tariff is not a percentage of the amount (that would reveal the amount
  itself) but **brackets** by deal amount (ADR 0024):
  `tariff: { currency, brackets: [{ upto, fee }, …] }`. A deal for an amount up to and including `upto`
  (and above the limit of the previous bracket) pays `fee` — one fee for the whole bracket. `upto: null` is the
  last bracket, with no upper limit; if there is none, the arbiter MUST NOT take a deal above the
  last limit.
  - The limits MUST be strictly increasing, and each next one MUST be at least twice
    the previous one; the fee MUST NOT decrease with the amount; there are no more than 16 brackets. Narrow brackets
    would reveal the amount. The arbiter SHOULD choose wider limits — for example, an order of magnitude apart (×10).
  - A party that has received a quote with a tariff that violates these rules MUST treat
    such an arbiter as unsuitable.
  - The arbiter names the fee for a particular deal in its quote; the deal amount comes in the request and
    is sealed for the requester and the arbiter. The requester checks the fee against the tariff by the amount.
  - An open fee reveals only the bracket — a range of the amount, not the amount itself.
  The fee is entered in the payment plan in advance. If there is no dispute, the payout to the arbiter is canceled
  (`cancel`) and no one pays anything.
- **Each party has a cap.** A party states how much it is willing to pay the arbiter: no more than
  a share of the deal amount and no more than a sum (`arbiter_fee_cap: { bp, max }`).
- **Who is in the lot.** The common arbiters whose fee fits the caps of **all** parties; if there are more than 16, the first 16 by did. So that any party
  can repeat the screening, the terms include `arbiter_quotes`, the signed quotes of **all** common arbiters, and `arbiter_urls`. Without the quote
  of even one common arbiter a party MUST refuse. A quote without a valid fee, deal key or the currency of the payment takes its author out of the lot.
  Nobody is eligible — the deal has no arbiter.
- **The seat.** While nobody holds the role, its place in `terms.payment` is held by keys that every party can derive: the seed is
  SHA-256(`"accord/arbiter-seat/v0\n"` ‖ JCS([the SHA-256 of JCS of each whole quote in the lot, as `sha256:…`, ordered by the did of the arbiter])). `keys.arbiter` is the did of the seat, `pay_to.arbiter` is
  its shielded address, `plan.draw` is `{ role: "arbiter", keys, appeal? }` — the sorted `deal_key`s from the quotes in the lot. The seat's keys are known to all
  parties, so they MUST NOT be accepted under anything; the network does not accept them (section 12).
- **A party MUST refuse** an offer if the lot is not exactly the eligible arbiters, if the seat does not follow from their quotes, if a quote was not given
  to the author or had expired when the offer was made, if an arbiter in the lot is itself a party to the deal, or if one of them is not on the party's list.
- **The fee in the plan** is the highest one in the lot: the deposits are made before it is known who is drawn.
- **Deals that continue a deal** (a change order, a continuation): their lot MUST be within the lot of the main deal.
- The lot SHOULD be used only in a plan where the ruling can really change the payouts: every payout (05) can be released by the arbiter's
  ruling, among other things.

## Dispute (v0)
1. A party signs a fact per the sphere profile (for example, `disputed`): the automatic
   payout by deadline stops. With this fact the network draws the arbiter in the next block and tells the parties (`drawn`, section 12).
2. The one who opened the dispute makes a **deposit** — the arbiter's fee (a deposit into the deal's escrow:
   `shield.escrow.deposit`, or `escrow.deposit` for open escrow, section 12). To contest it, the other party also makes
   a deposit.
3. A party finds the drawn arbiter by its key among the quotes of the lot and sends it `arbiter.dispute` `{ agreement, deal, statement, data? }`, where
   `deal` is the whole signed agreement: the arbiter has not seen it before. The arbiter MUST check the agreement, that its own quote is in the lot and that the
   network drew its key. The response is the case (`arbiter.case`).
4. The parties send explanations and evidence: `arbiter.evidence` `{ agreement, text, data? }`.
   The arbiter MUST NOT admit outsiders to the case. It accepts evidence only while the dispute is open, limits its size
   and keeps the signed envelopes.
5. The arbiter receives all signed facts of the deal from the ledger by subscription, like any party,
   from the moment it has taken the case.
   **The time for an answer** (ADR 0156). The case MUST say `answer: { until, waiting }`: until when the sides may answer and which roles have not spoken. The time is the arbiter's (3 days by default) and
   MUST NOT exceed half of what is left until the last deadline of the payment plan. Until then the arbiter MUST NOT rule while a side with money still locked in the deal is in `waiting`; when all of them have
   spoken or the time is over, it may. A side that learns of `disputed` from the network MAY bring the case to the arbiter itself.
6. A party can follow the case with the stream `arbiter.watch` `{ agreement }`.

## Ruling (v0)
- A ruling is a **fulfillment attestation** `ruling` from the role `arbiter` (05), with the data
  `{ forfeit: [<roles>], reason }`. The amounts per role are the fact's hidden amounts (shielded escrow, section 12):
  only those concerned by an amount receive its opening. If a payout goes to somebody else than the side
  (`pay_to` with another did: a principal, a joint purse), the arbiter MUST send the opening to that did too: without it the money cannot be claimed (ADR 0147). Roles to which the ruling assigns no amount get 0.
- **The loser pays:** `forfeit` — whose deposits to withhold. The arbiter's fee is paid out of the
  deposits (`from_deposits`), and the others' deposits are returned.
- **Guarantee deposit.** A sphere profile MAY require the performing parties to make a guarantee deposit
  equal to the arbiter's fee right after the payment is locked (condition `deposited`, section 05).
  If it is not made by the deadline — a full refund to the payer. Then "the loser pays" is always
  feasible: there is something to withhold from.
- The payment plan takes the payout amount from the ruling, if there is one (`amount_from` is a list
  of sources, with the arbiter's ruling first). The network returns the remainder to the payer.
- An arbiter SHOULD NOT rule until its fee is deposited: afterwards there is nothing to take it from.
- **Disclosure to the arbiter** (ADR 0155). The arbiter does not see the sealed parts of the deal. A party shows them with `arbiter.evidence`, `data: { opened }` — sealed for the arbiter alone,
  `{ <commit>: <content key> }`, for parts of the terms and of the quotes. The arbiter MUST open the part in the signed agreement itself and MUST ignore a key that does not fit its `commit`
  (section 04 §Private terms): so it sees what all sides have signed. A party SHOULD show only what the dispute is about. The same goes for a capsule sealed for the arbiter that does not open.
- **Why after the dispute.** The money is locked by then and the number is not known to the parties, so a deal cannot be made anew until a convenient
  arbiter comes up. A party SHOULD keep a list of several arbiters: a lot of one is no draw.
- An arbiter rules once: the network rejects a second `ruling` fact from the same role (`conflict`), except the ruling on an appeal.
- The network applies the ruling at the moment it is received or, if the deal has an appeal, when it is in force (§Appeal), and the parties learn of it by subscription.

**The principal of a side** (section 04 §The principal acts, ADR 0152) MAY bring the dispute and give statements in its place: the arbiter MUST accept them if the agreement names them in `principals`.
The same goes for whoever shows `acting` — the signature by the key of the role (section 04 §Acting by the key of the role, ADR 0154): a field of `arbiter.dispute`, `arbiter.evidence` and `arbiter.watch`.

## Appeal (v0, ADR 0164)
- **The terms.** An arbiter's quote MAY have `appeal: { ms, judge_ms }`: how long its ruling can be appealed (up to 30 days) and how long it takes at most to judge an appeal itself (up to 90 days). If **all** quotes of the lot
  have it, there are at least two of them and the fee is above zero, the seat's `draw` MUST have `appeal` with the longest `ms` and the longest `judge_ms`; otherwise it MUST NOT.
- **The wait.** After the ruling the deal stands still for `ms` (section 12 §Appeal). An arbiter SHOULD write the reason so that a side can decide in this time.
- **To appeal** a side other than the arbiter puts the fee of the seat into the deal with `appeal: true`. The network draws another arbiter from the same lot, the sides find it and bring it the case with `arbiter.dispute`, as in a dispute. The arbiter
  MUST check that the network has drawn it for the appeal. The case has `appeal: { ruling, until }`: the data of the first ruling and until when this one is possible. The amounts of the first ruling are hashes: a side MAY show them.
- **The time for an answer** is given anew and MUST NOT exceed half of what is left until `until`. In a claim the new arbiter tells the respondent with `arbiter.claim` as the first one did; the respondent MUST check that the network has drawn the sender after an appeal,
  and answers it anew. Either side of a claim may appeal.
- **The end.** The second ruling takes the place of the first. If there is none before `until`, the first one stands and the fee of the appeal returns to whoever put it in. Otherwise that fee is the second arbiter's, whatever it has ruled. There is no third instance.
- The first arbiter sees `appealed: true` in its case and does nothing more in it.
- Whoever acts on a ruling outside the deal (a bond, a listing, a rating) MUST wait until it is in force.

## Claim after a deal is closed (v1, ADR 0138)
A side of a closed deal says that the other one does not keep what outlives the deal: rules of return, a warranty. Profile `claim/v1`.
- **The agreement** has the roles `claimant` (the author) and `respondent` and only the author's signature: `acceptances` is empty. The respondent has accepted these arbiters in the first deal. The terms: `{ deal, role, ask, respondent_url, arbiter_quotes, arbiter_urls, payment }`:
  - `deal` — the first deal, whole; `role` — the respondent's role in it;
  - `ask` — `{ amount, currency, statement }`, sealed for the respondent and all the arbiters of the lot;
  - `arbiter_quotes` and the seat (`plan.draw`, `keys.arbiter`, `pay_to.arbiter`) MUST be the same as in the first deal; `keys.respondent` — the respondent's key in the first deal; the network and the currency are those of the first deal.
- **The plan**: payer `claimant`, `dispute_event: "disputed"`;

  | No. | To | From | When |
  |---|---|---|---|
  | 0 | the arbiter | the claimant's lock: the fee of the seat | the ruling |
  | 1 | the claimant | the deposit of `respondent` | the ruling, the amount is its `claimant` |

  Without a ruling by the deadline (60 days by default) everything goes back.
- **Whose money** (ADR 0147). `pay_to.claimant` MUST be the address of the claimant's role in the first deal: what is ruled goes to whoever paid; the arbiter and the respondent MUST check it.
  The principal of a side (section 04) MAY be the claimant instead of it, but not against the one who acted for them in this role. A claimant who holds the key of a role other than the respondent's puts `acting` into the terms (section 04 §Acting by the key of the role). The claimant MAY pay the fee from an allowance of the same principal or from the joint purse the money goes to (ADR 0151). The
  respondent SHOULD send the claimant a copy of the opening of its deposit (section 12, `copies`).
- **The course.** The claimant locks the fee and signs `disputed`; the network draws the arbiter; the claimant sends it `arbiter.dispute` with the agreement of the claim. The arbiter MUST check everything above, that its quote was given for the first deal, that the network has drawn it and that the first deal is
  closed: while it is open, the dispute belongs there.
- **The respondent is told by the arbiter**: `arbiter.claim { deal, answer_until }` to `respondent_url`, with growing pauses until it gets through. The respondent MUST check that the network has drawn the sender for this claim. The arbiter MUST NOT rule before `answer_until` if the respondent has not answered.
- **The time for the answer** (ADR 0145) runs from when the claim has reached the respondent: three days by default. While it has not, the arbiter tries to reach the respondent for 14 days by default from
  when it took the case, and MUST NOT rule in this time. A claim that comes at the end of these days or later still sets `answer_until` no later than their end plus the time for the answer. All of this
  together MUST NOT take more than half of the claim's term. The claimant sees `claim { answer_until, told }` in `arbiter.case`; `told: null` — not delivered yet, and `answer_until` is then the end of the attempts.
- **A new address** (ADR 0142). A side of a deal with a lot that now answers at another address SHOULD tell the arbiters of its deals: `arbiter.moved { url, quotes }`, `quotes` — the ids of
  this arbiter's quotes in those deals (no more than 500 in a message), with growing pauses until it gets through. The reply is `arbiter.moved { known }`, the number of quotes the arbiter has given. The
  arbiter MUST keep the address only for the sender's did and only under its own quotes, and a message with an earlier `created_at` MUST NOT replace a later one. For a claim the arbiter
  MUST prefer such an address of the respondent to `respondent_url`, and SHOULD deliver at once a claim that could not be delivered before. The address is not published.
- **Asking for it** (ADR 0144). A side of a deal that does not find another side at the address it knows MAY ask the arbiters of the deal: `arbiter.where { quote, side }`, `quote` — the id of
  this arbiter's quote in the deal, `side` — the did. The reply is `arbiter.where { url }`, `null` if that side has told nothing. The arbiter MUST answer only the one the
  quote was given to (`to`), or whoever adds `deal` — the concluded agreement with this quote — and is a side of it, a principal of a side, or shows `acting` by the key of a role (ADR 0153);
  otherwise `not_found`. The one who asks MUST use the address only if the side itself answers at it with its signed card (section 10).
- **The answer** — `arbiter.evidence`. The respondent MAY make a deposit for payout 1 (the claimed sum and the fee) and SHOULD attach the opening of its line sealed for the arbiter (`data.deposit`): from it the arbiter sees how much is secured.
- **The ruling** has `amounts.claimant`. If it is above zero, `forfeit` is `["respondent"]`; if it is more than what is secured, also `unpaid: ["respondent"]`. The arbiter SHOULD add the fee to the sum if the claim is justified, and SHOULD refuse a claim about what has already been ruled on when it is shown the earlier closure.
- What the ruling means for reputation — section 07 §Lost claims.

## Finding arbiters (ADR 0157)
- An arbiter MAY publish `arbiter.listing` at indexers, one per currency, by the common schema `arbiters` (version 0): `{ name, about?, currency, brackets: [{ upto?, fee }], profiles?, languages?, country?, answer_hours? }`.
  `brackets` is its tariff, the last one without `upto`; `profiles` — the profiles it judges, absent — any.
- A listing is what the arbiter says about itself. That it may judge is said only by an accreditor: the agent MUST leave only those whose accreditation by the person's own trusted accreditors is in force, and MUST take
  the address from the accreditor's journal (§Accreditation of arbiters), not from the indexer.
- The search narrows the person's list. A party SHOULD NOT narrow it to a single arbiter: a lot of one is no draw. The arbiter's quote for the deal MUST still be checked as usual: a listing binds nobody.

## Accreditation of arbiters (v0)
- An arbiter locks a **stake in favor of the accreditor** in the network (`stake.lock`, section 12) and gets
  a signed receipt: `{ v, ledger, id, party, beneficiary, amount, currency, purpose, at, state, sig }`,
  signature `"accord/stake/v0\n"` ‖ JCS(without `sig`). Without judges only the beneficiary can dispose of the stake (`stake.resolve`:
  `release` | `slash`); with them — §Judging a stake.
- What is required is told by the accreditor: `accreditor.stake {}` → `{ chain, arbiter_min_stake, verifier_min_stake, stake_terms }`. The stake MUST be locked on exactly `stake_terms` (`null` — without judges).
- Application to the accreditor: `accreditor.apply { role: "arbiter", name, url, stake }`. The accreditor MUST
  check the receipt (a ledger it trusts, the applicant = `party`, itself = `beneficiary`,
  `state = locked`, the amount not below the minimum) and that this stake has not served another application: one stake —
  one application. On refusal the stake is returned.
- Approval is an `accord.accreditation.arbiter` record in the accreditor's journal:
  `{ arbiter, valid_from, valid_until, url, name, stake }`. Revocation is an
  `accord.accreditation.revoke` record; for bias or a violation the stake MAY be taken (§Judging a stake).
- **A party's list of arbiters** is everyone currently accredited by its trusted accreditors.
  The parties are subscribed to the accreditors' journals (section 03): a revoked arbiter drops out of the choice
  for everyone at the same moment, without polling. The arbiter's address is taken from the accreditor's journal.
- **The arbiter has moved** (ADR 0146). At every start the arbiter SHOULD tell its accreditor its address: `accreditor.address { url }`, with growing pauses until it gets through; the reply is the
  same `{ url }`. The accreditor MUST accept it only from an arbiter whose accreditation is in force (otherwise `forbidden`) and only for that arbiter itself; if the address is new, it appends
  `accord.accreditation.arbiter.address { arbiter, url }` to its journal, at most once an hour (`limit`). The accreditation and the stake do not change.
- The latest address in the journal — from an accreditation or such a record — is the one to use, for new deals and for disputes and claims in earlier ones, also when the accreditation
  has ended since. `arbiter_urls` of a deal are for when the journals do not know the arbiter or are out of reach. A record from anybody but a trusted accreditor MUST be ignored.

## Judging a stake (ADR 0165)
The same for an arbiter and for a verifier (section 09).
- An accreditor SHOULD require a stake with judges (section 12 §Judged stake) and SHOULD name as judges courts, other accreditors or arbiters that do not depend on it. The judges are in the record of the accreditation (`stake.judges`, `deposit.judges`): whoever chooses which accreditors to trust sees them.
- Whoever has suffered complains to the accreditor or to any of the judges, with the documents of the case; each of them MAY accuse. `to` MUST be whoever has suffered.
- `reason` and `text` are public for ever: they MUST NOT have personal data; the documents go to the judges directly.
- A ruling replaced on appeal is not a violation by itself.
- When the stake is taken so that less than the minimum is left, or its return has been asked for, the accreditor MUST revoke the accreditation at once. It learns of it from the network, not by asking. In an urgent case it MAY revoke before the judges have decided.

## Insurer (v0)
- The insurer is a separate role in the agreement (`insurer`). It takes on a party's risk for a premium. Its
  obligation is **secured by a deposit** in the deal's escrow for the full coverage, so
  there is no need to check the insurer's solvency, and it needs no accreditation.
- The insurer's quote: `{ coverage, premium, insured }` — the coverage, the premium, who is insured.
- The insurer MUST accept only if:
  - the premium in the plan matches the quote;
  - the sum of the payouts from its deposit (`from_deposit: insurer`) equals the coverage;
  - the indemnity goes only to the insured;
  - the indemnity is released only by a fact of an independent party — not the insurer itself and not the insured (for
    example, by an arbiter's ruling);
  - every arbiter in the lot is on the insurer's trusted list (kept by subscription to the accreditors' journals), and only the drawn one
    assigns the amount of the indemnity (`amount_from`);
  - the premium payout has no `cancel` and is always made when the indemnity is made;
  - the plan has the arbiter's fee paid from the parties' deposits (`from_deposits`, or `from_deposit` of another role),
    not from the insurer's deposit.
- The insurer MUST deposit the coverage only after the insured has deposited a premium of at least the quoted one and a
  deposit for the arbiter's fee has been made; it learns of this through its subscription to the deal, without polling.
- The insurer MUST NOT be in the arbiters' lot of the same deal: it has an interest in paying less.
- For how this works in commerce, see `spec/domains/commerce/README.md`.
