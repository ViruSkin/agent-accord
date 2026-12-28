# 06. Arbitration

## Purpose
How a dispute under an agreement is resolved if the parties disagree.

## The arbiter in the agreement (v0)
- The arbiter is a participant with the role `arbiter` in the agreement. It is named **in advance**, in the
  offer. The arbiter MUST sign an acceptance, like any party.
- **An arbiter is optional.** The protocol does not require one. Whether to require one is each party's
  own rule. Without an arbiter a dispute is closed only by an amicable settlement (05, condition `agree`).
- **Choice — from the common ones, by lot.** Each party states which arbiters it accepts
  (the shop and the carrier in their quotes, the buyer in the terms). The arbiter MUST be among those common
  to all. The specific one is drawn by lot, which any party can verify: the list
  is sorted, the index is the first 6 bytes of SHA-256(seed) modulo the length, and the seed is data of the deal
  (for example, the quote ids). No party can pick a convenient arbiter for a deal,
  and an expensive one is screened out by the caps.
  A party for which the arbiter was not chosen by lot MUST refuse.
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
- **Screening before the draw.** The lot is drawn only among the common arbiters whose fee fits the
  caps of **all** parties. So that any party can repeat the screening, the offer includes
  the signed quotes of **all** common arbiters. Without the quote of even one common arbiter,
  a party MUST refuse.
- An arbiter SHOULD accept only if its ruling can really change the
  payouts: in the payment plan (05) every payout can be released by the arbiter's ruling, among other things.

## Dispute (v0)
1. A party signs a fact per the sphere profile (for example, `disputed`): the automatic
   payout by deadline stops.
2. The one who opened the dispute makes a **deposit** — the arbiter's fee (a deposit into the deal's escrow:
   `shield.escrow.deposit`, or `escrow.deposit` for open escrow, section 12). To contest it, the other party also makes
   a deposit.
3. A party sends the arbiter `arbiter.dispute` `{ agreement, statement, data? }`. The response is the case
   (`arbiter.case`).
4. The parties send explanations and evidence: `arbiter.evidence` `{ agreement, text, data? }`.
   The arbiter MUST NOT admit outsiders to the case. It accepts evidence only while the dispute is open, limits its size
   and keeps the signed envelopes.
5. The arbiter receives all signed facts of the deal from the ledger by subscription, like any party.
6. A party can follow the case with the stream `arbiter.watch` `{ agreement }`.

## Ruling (v0)
- A ruling is a **fulfillment attestation** `ruling` from the role `arbiter` (05), with the data
  `{ forfeit: [<roles>], reason }`. The amounts per role are the fact's hidden amounts (shielded escrow, section 12):
  only those concerned by an amount receive its opening. Roles to which the ruling assigns no amount get 0.
- **The loser pays:** `forfeit` — whose deposits to withhold. The arbiter's fee is paid out of the
  deposits (`from_deposits`), and the others' deposits are returned.
- **Guarantee deposit.** A sphere profile MAY require the performing parties to make a guarantee deposit
  equal to the arbiter's fee right after the payment is locked (condition `deposited`, section 05).
  If it is not made by the deadline — a full refund to the payer. Then "the loser pays" is always
  feasible: there is something to withhold from.
- The payment plan takes the payout amount from the ruling, if there is one (`amount_from` is a list
  of sources, with the arbiter's ruling first). The network returns the remainder to the payer.
- An arbiter SHOULD NOT rule until its fee is deposited: afterwards there is nothing to take it from.
- **A capsule that does not open.** If the terms sealed for the arbiter do not open, a party shows the content key; `commit`
  (section 04 §Private terms) proves that these are the signed terms.
- **Choosing by lot** spreads the cases; it does not protect from collusion, since a party can try offers. The protection is the
  list of arbiters both parties trust.
- A ruling is final: a second ruling in the same case is NOT ALLOWED — the network rejects a second `ruling` fact
  from the same role (`conflict`).
- The network applies the ruling at the moment it is received, and the parties learn of it by subscription.

## Deferred
- Deadlines for the parties' statement and response.
- Appeal.
- The arbiter's access to private data of the deal (for example, to a sealed address).
- Finding arbiters through an indexer instead of trusted lists.

## Accreditation of arbiters (v0)
- An arbiter locks a **stake in favor of the accreditor** in the network (`stake.lock`, section 12) and gets
  a signed receipt: `{ v, ledger, id, party, beneficiary, amount, currency, purpose, at, state, sig }`,
  signature `"accord/stake/v0\n"` ‖ JCS(without `sig`). Only the beneficiary can dispose of the stake (`stake.resolve`:
  `release` | `slash`).
- Application to the accreditor: `accreditor.apply { role: "arbiter", name, url, stake }`. The accreditor MUST
  check the receipt (a ledger it trusts, the applicant = `party`, itself = `beneficiary`,
  `state = locked`, the amount not below the minimum) and that this stake has not served another application: one stake —
  one application. On refusal the stake is returned.
- Approval is an `accord.accreditation.arbiter` record in the accreditor's journal:
  `{ arbiter, valid_from, valid_until, url, name, stake }`. Revocation is an
  `accord.accreditation.revoke` record; for bias or a violation the accreditor MAY slash the stake.
- **A party's list of arbiters** is everyone currently accredited by its trusted accreditors.
  The parties are subscribed to the accreditors' journals (section 03): a revoked arbiter drops out of the choice
  for everyone at the same moment, without polling. The arbiter's address is taken from the accreditation.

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
  - that arbiter is on the insurer's trusted list (kept by subscription to the accreditors' journals), and only it
    assigns the amount of the indemnity (`amount_from`);
  - the premium payout has no `cancel` and is always made when the indemnity is made;
  - the plan has the arbiter's fee paid from the parties' deposits (`from_deposits`, or `from_deposit` of another role),
    not from the insurer's deposit.
- The insurer MUST deposit the coverage only after the insured has deposited a premium of at least the quoted one and a
  deposit for the arbiter's fee has been made; it learns of this through its subscription to the deal, without polling.
- The insurer MUST NOT be the arbiter in the same deal: it has an interest in paying less.
- For how this works in commerce, see `spec/domains/commerce/README.md`.
