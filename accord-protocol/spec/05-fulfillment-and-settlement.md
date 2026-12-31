# 05. Fulfillment and settlement

## Purpose
How fulfillment is recorded and how money is paid out on it. The payment decision:
`accord-project/decisions/0004-payment-crypto-escrow.md`.

## Fulfillment attestation (v0)
`fact = { v: 0, agreement: <agreement id>, party, role, event, data, at, sig }`.
Signature: `"accord/fact/v0\n"` ‖ JCS(without `sig`).
- `role` MUST be a role of `party` in the agreement.
- The vocabulary of `event` is set by the sphere profile (`[a-z][a-z0-9_]*`). `data` holds the details,
  for example the actual amount.
- The time for conditions is taken **by the ledger's clock** — when it received the fact, not the participant's
  `at`.

## Payment plan — escrow (v0)
It is in the agreement's terms: `terms.payment`. All parties sign it together with the
agreement.

```
{ mode: "escrow", ledger: <ledger did>, ledger_url?: <hint>, payer: <role>, currency,
  payouts: [ { to: <role>, cap: <maximum>, amount_from?: { fact, by, field } | [ … ], release: <condition>,
               cancel?: <condition>, from_deposits?: true } ],
  refund_all: <condition>, forfeit_from?: { fact, by, field },
  dispute_event?: <dispute fact>, settlement_event?: <amicable settlement fact> }
```

- The sum of all `cap` is locked, except for `from_deposits` payouts — those come from the parties' deposits
  made in the course of the deal (`shield.escrow.deposit`, or `escrow.deposit` for open escrow, section 12).
- `cancel` — the payout is canceled (not needed) if the condition is met before `release`.
- The deal closes when every payout has been made or canceled. Deposits are returned to those
  who made them, except for the roles from the `forfeit_from` field (for example, of the arbiter's ruling); the
  remainder goes to the payer.
- The payout `to` happens when `release` is met. The amount is `cap` or the integer field
  `field` from the `amount_from` fact, but no more than `cap`. If `amount_from` is a list, the
  first source whose fact exists applies (for example, first the arbiter's ruling, section 06, then
  the seller's actual amount). A payout is **final**.
- A fact named as an amount source (`amount_from`) MUST carry every such field — an integer ≥ 0 (in shielded
  escrow, the hash of the amount). The network MUST reject a fact without the field: otherwise "no field" would read as
  "the whole line".
- **An amount stated at a meeting (ADR 0107).** If a fact carries a meeting proof (`cosign`) and the plan takes amounts
  from it, it MUST contain `act` (the hash of the act) and `about = sha256(JCS({ act, sums: { field: value } }))`, where
  `sums` is all the fields from which the plan takes amounts (hashes in shielded escrow). The network MUST recompute
  `about` and reject a mismatch. The device that confirms the meeting MUST obtain the openings of these hashes and check
  the amounts before signing.
- A role states an amount **once**: a second fact with the same event from the same role, if the plan takes an amount
  from it, MUST be rejected by the network (ADR 0106). Otherwise the amount could be changed at the last moment of the
  objection period (`after` is counted from the first fact). A mistake is corrected by a dispute or an arbiter's ruling.
- When all payouts have been made, the remainder is returned to the payer.
- If `refund_all` is met before the first payout, everything is returned to the payer.

### Condition language
| Condition | True when |
|---|---|
| `{ fact, by }` | there is a fact `fact` from role `by` |
| `{ all: [...] }`, `{ any: [...] }`, `{ not: … }` | and / or / not |
| `{ after: { fact, by, ms } }` | `ms` has passed since the fact was received |
| `{ deadline: { ms } }` | `ms` has passed since the funds were locked |
| `{ time: { at } }` | the moment `at` (ms since the epoch) has come by the network's clock — a deadline shared by many deals (ADR 0088) |
| `{ group: { id, outcome } }` | the outcome of a threshold group (section 12 §Groups): `reached` — the group is decided, the threshold is met and the deal is admitted to it; `failed` — the group is decided, and either the threshold is not met or the deal is not admitted. Before the decision, neither. A plan MAY refer to no more than one group (ADR 0088) |
| `{ posted: { by, topic, field?, min?, max?, ms? } }` | the common fact `topic` is posted on the network by the participant `by` (section 12 §Common facts); `field` — the value exists and is within `min`…`max`; `ms` — this much time has passed since it was posted |
| `{ payout: { n, is } }` | the payout number `n` of this plan is decided: `is` — `released` or `cancelled`. Only a payout with a smaller number than the one with the condition; not in `refund_all` (ADR 0173) |
| `{ deposited: { by, min, commit? } }` | the role has made deposits into the deal for an amount of at least `min`; with `commit` (the hash of a hidden condition: minimum amount, currency, salt — section 12 §Shielded escrow) only deposits whose proof answers this hash count: the currency and amount are checked by the network but not visible to it (ADR 0087) |
| `{ agree: { fact, by: [roles] } }` | all the roles have signed a fact with **identical** data (latest signatures) — an amicable settlement |
| `{ cosigned: { fact, by, with, near? } }` | the fact of role `by` carries a **meeting proof** of role `with` (`data.cosign`): a signature with the key of role `with` in this deal: `"accord/meeting/v0\n"` ‖ JCS(`{ role, escrow, nonce, at, about?, challenge?, peer? }`). A token without `challenge` must be no older than 5 minutes; a near channel token (with `challenge` and `peer`) has no time limit, but its `at` must be no earlier than the deal's lock (minus a minute for clocks) and no later than network time plus a minute: a meeting without connectivity reaches the network later (ADR 0090). The network MUST verify the signature when accepting the fact and reject a fact with an invalid signature; if the token has `peer`, it MUST be the key of role `by` (ADR 0012). `near: true` — only a token obtained over the near channel qualifies (with `challenge`, §Meeting over the near channel, ADR 0026) |

The calculation is deterministic: the same facts and time give the same result for any party.

## Network
Escrow, deposits and payouts are executed by the Accord Network — section 12 (§Open escrow, §Shielded escrow).
Conditions are evaluated by network time; a contractual deadline fires exactly by the block time, without polling.
`currency` is an ISO 4217 code: in the network it is an issuer's currency, one to one with the national one (`¤RUB`, ADR
0009).

- **Open escrow** — amounts and parties are visible to the network; for deals where privacy is not needed.
- **Shielded escrow** — the network sees the plan's conditions, the one-time role keys and the hashes of the lines, but
  neither amounts nor people; "whoever is entitled collects": the payee collects the line itself with a proof (section
  12). A plan has up to 40 payouts and is no longer than 64 KB in canonical form.
- The parties learn of every change through a subscription to a network node (section 12 §Node and participants): there
  are no state queries.
- The network does not see agreements: each party MUST check the plan and role keys of a deal opened in the network
  against `terms.payment` of its agreement; a party does not recognize or perform a deal with a different plan or keys.
  A party MUST write down the terms of agreements concluded without a connection to the network before it accepts a
  snapshot of open deals.
- Facts are accepted until the deal is closed; the network checks the meeting proof (`cosigned`) when accepting the
  fact, in both open and shielded escrow.
- The former simulator `accord-ledger` (`ledger.*` messages) remains only for the old simulation world.

**What a party checks before it acts.** The currency of the lines and of the deal against its own quote, not only the amount; the role that
signed a fact, not only the name of the event: a fact signed by another role is not a reason to act. Handling a fact MUST be safe to
repeat: after a restart the same facts come again. What was reserved for a deal is released when the deal closes or was not paid.

## Settlement modes (defined by the sphere profile)
- Escrow in the Accord ledger — the **first mode implemented**.
- Bank payment did not become a separate mode: a party pays from its account at the issuing bank, and the bank issues
  what is missing at the moment of locking (section 12 §Issuer account, ADR 0102).
- Without money (barter, free access).

A dispute is decided by the arbiter (section 06): its ruling is a `ruling` fact, and the network pays out on it
immediately.

## Stages (v0, ADR 0036)
Work in parts is **stages**. A sphere profile with stages SHOULD build its plan by this rule; the core introduces
nothing new for it — only payouts and the condition language.
- Each stage is its own payout to the contractor. Payment for all stages is locked at once on conclusion.
- A stage is handed over by the contractor's fact (`done_k`, `data.about` is the hash of the stage act) and is paid
  when:
  - the client has accepted it with an `accepted_k` fact with the same `about`, or
  - the inspection period has passed since the handover (`after`) and there is no dispute.
- A stage not handed over is **canceled** (`cancel`) if the work was stopped (a `stop` fact from either party) or if
  this stage or any earlier stage not handed over is overdue (`deadline` from the lock). A stage that has been handed
  over is not canceled by a stop. The money of canceled stages is returned to the payer on closing.
- A dispute (`dispute_event`) freezes everything unpaid: neither silence, nor a stop, nor a deadline has effect any
  longer. There is one arbiter's ruling per deal (section 06), and it MUST assign an amount to each unpaid stage (field
  `stage_k`, no field means 0). Paid stages are final.
- In shielded escrow the payer locks its payouts in one transaction — up to 4 lines, so there are up to 4 stages (v0).
- An example is the `works/v0` profile (`domains/works`).

## Recurring payments (v0, ADR 0037)
Payment on a schedule (for a month of housing, for a service period) is **recurring payments**. A profile SHOULD build
them like this:
- The main agreement is for the whole term: the payer's deposit and what is paid immediately. Each subsequent payment is
  a **separate agreement** with a reference to the main one and the period number (`terms`), on the payee's quote for
  that period; the money goes to the payee immediately on locking. The signed agreement is the receipt for the period.
- The payer (its agent) pays, not the payee: the payee MUST NOT debit by itself. The agent pays by a **one-shot
  trigger** exactly on the payment day from the agreement (not by polling), and only the amount from the agreement —
  that is precisely the person's consent; the amount can be changed only by a new agreement. If it did not pay, the
  agent tells the person.
- The payee MUST refuse a payment for a period outside the term, for one already paid, and after the agreement has
  ended.
- Non-payment does not give the payee the right to debit by itself: the debt is calculated in the termination act
  (signed by both parties) and taken from the deposit, otherwise by an arbiter's ruling.
- If an AI pays under an AP2 mandate, the gateway checks the frequency (section 14).
- An example is the `lease/v0` profile (`domains/lease`).

## Earnest money and preliminary agreement (v0, ADR 0079)
The terms are agreed now and payment is made later — a **preliminary agreement**: the same sphere agreement with all its
terms, but only the **earnest money** is locked right away, and the payer pays in the balance by a deadline. The profile
builds its usual plan and transforms it by a common rule (`withEarnest` in the core); the parties and the network check
the resulting plan as usual.

Parameters: `to` — the role that gets the earnest money; `due_ms` — the deadline for the balance, `counter_ms` — the
deadline for the counter-earnest (both from the lock of the earnest money, `counter_ms` < `due_ms`); `rest` — the
balance; `counter` — the counter-earnest; the profile's conditions `success` (fulfilled for `to`, without an arbiter's
ruling), `void` (through no one's fault), `fault` (the fault of `to`).

The rule (X is the payer, R is `to`):
- payouts of the main plan that X would lock right away get `from_deposit: X`; every `deadline` of the main plan
  (and of `success`, `void`, `fault`) is shifted by `due_ms`;
- "paid" — `{ deposited: { by: X, min: rest } }`; "counter-earnest made" — `{ deposited: { by: R, min: counter } }`;
- **R's withdrawal** = counter-earnest made ∧ (`withdraw` from R before payment ∨ `fault`);
- **X's withdrawal** = counter-earnest made ∧ not paid ∧ there was no withdrawal by R ∧ (`withdraw` from X ∨ the
  `due_ms` deadline);
- **fell through** = (the `counter_ms` deadline ∧ counter-earnest not made) ∨
  `{ agree: { fact: "release", by: [X, R] } }` ∨ `void`;
- `refund_all` of the main plan applies only after the balance is paid: `(refund_all ∧ paid) ∨ fell through` —
  otherwise the payer could get the earnest money back without withdrawing (for example, by stopping the work);
- "X's withdrawal ∨ R's withdrawal ∨ fell through" is added to the `cancel` of each payout of the main plan (for
  `from_deposits` payouts, only without a dispute);
- the payout of the **earnest money** to R (locked on opening): `release` — X's withdrawal ∨ `success` ∨ an arbiter's
  ruling (field `earnest`); `cancel` — R's withdrawal ∨ fell through;
- the payout of the **counter-earnest** to X from R's deposit: `release` — R's withdrawal ∨ an arbiter's ruling (field
  `counter`); `cancel` — X's withdrawal ∨ `success` ∨ fell through.

The outcome: X withdrew or did not pay — the earnest money goes to R, the counter-earnest is returned; R withdrew — the
earnest money goes back and the counter-earnest goes to X (double); fell through — both go back; fulfilled — the earnest
money goes to R toward the price, the counter-earnest goes back. The main plan's payout to R MUST be smaller by the
earnest money: the earnest money is part of the price. The lower bounds of the balance and the counter-earnest are
revealed to the network. An example is the `property/v0` profile (`domains/property`).

## Open questions
- Changing the terms in the course of a deal (new stages, a different price) — currently only by a new agreement.

## Payouts from a role's deposit (v0)
- A payout MAY have `from_deposit: <role>`: it comes from that role's deposit rather than from the payer's
  lock, and is not included in the locked amount.
- The payout is no more than what that role has deposited, less what has already been taken from its deposit.
- On closing, the role's deposit is returned less such payouts. The deposit of a role that secures its own
  `from_deposit` payout (the insurer's coverage) is not used for `from_deposits` payouts and is not withheld under
  `forfeit_from`.
- `from_deposits` payouts (the arbiter's fee) are taken only from deposits: first those of the roles from
  `forfeit_from`, then the others in the order they were made, and no more than the free remainder of the deposits; they
  do not touch the payer's lock.
- Such payouts are not included in the closure certificate (section 07): they are not an outcome of the deal.
- This is how insurance works: the insurer's premium comes from the insured's deposit, the indemnity
  from the insurer's deposit (section 06).

## Meeting over the near channel (v1, ADR 0026)
**What it proves.** The device with the role key took part live, in answer to this very challenge. The round trip shows that
relaying was not slow, not that the people stood next to each other: whoever has the key and a fast relay will pass. Where a
distance matters more, the device measures it at the radio level. A token without a challenge (a string or a picture) can be
shown by anyone who has seen it within 5 minutes; a sphere profile that relies on the meeting SHOULD require a challenge.

The meeting proof is passed between the parties' devices when they are next to each other — over Bluetooth LE or NFC,
not as an image. An image can be photographed, forwarded or coaxed out of someone ("send me the code, I'll leave it at
the door"), and a token signed in advance lived for several minutes in anyone's hands. Here the token is signed in
response to a fresh challenge from the other party and is good only for that party.

- **Label.** A person's device MAY advertise a random label over BLE, new in every session. It
  MUST NOT reveal either the person or the deal.
- **Challenge** — a frame `{ t: "hello", v: 1, challenge, hint, box }` from the party whose fact will carry the proof
  (the one handing over or receiving: a courier at the door, a counter, a reception desk, a seller at a meeting):
  - `challenge` — 16 random bytes;
  - `hint` = the first 16 bytes of SHA-256(`"accord/meet-hint/v1\n"` ‖ escrow ‖ `"\n"` ‖ challenge) — the device uses it
    to find its deal;
  - `box` — AES-256-GCM with the key K = SHA-256(`"accord/meet-key/v1\n"` ‖ escrow ‖ `"\n"` ‖ challenge), AAD
    `"accord/meet/v1"`, containing `{ role, with, at, about, sig }`. `sig` is a signature with the key of role `role` in
    this deal over `"accord/meet-hello/v1\n"` ‖ JCS({ escrow, role, with, challenge, at, about? }).
  An outsider who does not know the deal id learns neither the deal nor the roles.
- **The person's device** MUST:
  - find the deal by the hint;
  - check that the challenge is addressed to its role, is signed with the key of the named role from this deal and is no
    older than a minute;
  - measure the round trip (see below);
  - show the person who is nearby, for which deal, and which act is being confirmed, and sign the token **only
    after the person's consent**;
  - if the challenge has `about` (the hash of the act), confirm only the `about` that the person has already viewed and
    agreed to; a challenge with a different `about` is refused without asking.
  The token is a meeting proof (05) with the fields `challenge` (from the challenge) and `peer` (the role key of the
  challenger). The answer is a frame `{ t: "token", box }` with the same key K. A refusal is `{ t: "refuse", reason }`.
- **The ping-pong round trip.** Both parties measure the round trip: `{ t: "ping", n }` → `{ t: "pong", mac }`, where
  `mac` = the first 16 bytes of SHA-256(`"accord/meet-pong/v1\n"` ‖ K ‖ n). There are 4 round trips, and the longest
  must be no more than 30 ms. Otherwise the party is far away, it looks like relaying over a network, and the meeting
  MUST NOT be confirmed. Software measurement is an estimate; measurement at the radio level is more accurate (a UWB
  ranging chip, if the device has one).
- **The verifying party** MUST verify the token: the signature with the key of role `with`, its own `challenge` and its
  own key in `peer`. The session is closed with a frame `{ t: "done" }`.
- **Without connectivity** (ADR 0090). The challenge, the round trip and the token are only between the devices: they do
  not need the network. A device without connectivity keeps the token and sends the fact as soon as connectivity
  appears; the network accepts a near channel token of any age if it was signed after the deal was locked. The network
  evaluates the plan's deadlines by the time the fact arrives: a fact that arrives after a deadline (for example, for
  lateness) no longer cancels that deadline — the device SHOULD be built so that it sends the fact at the first
  connection.
- **The AI does not see this.** The person's consent is given on their device or on the gateway's personal page, not in
  the AI's replies.
- Transport: a frame is JSON in UTF-8. BLE GATT, NFC ISO-DEP and so on are up to the device; the protocol defines only
  the frames.

## Call auction (v0, ADR 0092)
The `call-auction/v0` profile is common to all spheres where many buyers and sellers of one asset meet at
one price. A period `market` (a string of the venue, distinct for each period) closes at an announced moment.
- **An order** is `{ side: "buy" | "sell", qty, limit }`: the quantity is an integer > 0, the limit price per unit is an
  integer ≥ 1. Before the close a participant gives the venue only the digest
  `commit = hashId({ market, side, qty, limit, salt })`; it reveals the order and salt after the close, by a one-shot
  trigger. An order that is not revealed or does not match its digest does not take part.
- **The period price** is one for all: among the orders' limit prices, the one at which the volume `min(demand, supply)`
  is largest (demand is purchases with a limit ≥ the price, supply is sales with a limit ≤ the price); among equals, the
  one with the smallest imbalance `|demand − supply|`; if still equal, the highest when demand exceeds supply, otherwise
  the lowest.
- **Allocation.** The buy queue goes by limit from the highest, the sell queue from the lowest; equal limits go by
  digest. Each queue is filled up to the period volume, the last order partially. Fills `{ buy, sell, qty }` are
  made pairwise along both queues.
- **The result** is `{ v, market, organizer, asset, currency, closed_at, orders: [{ deal, commit, order, salt }], price,
  fills, sig }`, signed over `accord/call-auction-result/v0\n` ‖ JCS. A participant MUST verify the signature, recompute
  the price and fills from the revealed orders (`verifyCallResult`) and find its own order exactly as it revealed it.
- The venue MUST NOT accept digests after the close or reveals before it. The venue cannot front-run an order:
  before the close it sees only digests.

## Auction (v0, ADR 0084)
The `auction/v0` profile is common to all spheres. The organizer's lot: `{ lot, currency, min_price, deposit, closes_at,
reveal_ms, pay_ms, about?, reverse?, max_price?, reserve?, score?, winners?, open?, one_per_group?, parts?, judges? }` (quote `{ auction: lot }` →
`{ lot, arbiters, deal_key, pay_to }`). `about` is what is being auctioned (the organizer's description). Reverse
auction (`reverse: true`): a bid is the price at which the participant will do the work;
`min_price ≤ amount ≤ max_price` is allowed, the lowest wins (among equals, the smaller `commit`); `reverse` and
`max_price` are part of the signed result, and a participant checks the winner by the same rule. The organizer and a
participant MAY each be either a person's agent or a node.
- Dispute over the result: a participant whose result does not check out (signature, reveals, rule, own bid, a won/lost
  mark that does not follow the result) submits `disputed` and deposits the arbiter's fee (payout 1); the organizer MUST
  deposit an equal guarantee. The arbiter sees the deal's facts in the network (the mark with the signed result and the
  participant's `reveal`) and checks them by the same rule (`auctionFindings`). A violation by the organizer —
  `deposit: 0`, `forfeit: [organizer]`: the bid deposit goes back, the organizer pays the arbiter.
- The participant's deal: roles `bidder`, `organizer`, with an arbiters' lot (section 06); `terms: { lot, commit, reveal_ms }`,
  `commit = hashId({ lot, amount, salt })`; `reveal_ms` is from the lock to the close plus the reveal window. The
  organizer MUST refuse after the close, when the reveal deadline differs from the close by more than the tolerance, and
  when a digest is repeated.
- The plan (`bidPlan`): the bid deposit `deposit` goes to the organizer on `(reveal deadline ∧ no reveal)` ∨
  `(won ∧ purchase deadline ∧ no settled ∧ no bought)` ∨ `(won ∧ credited ∧ no settled)` ∨ ruling; back on `lost` ∨
  `settled` ∨ `(purchase deadline ∧ no won ∧ reveal)`; all of it without a dispute. The arbiter's fee is paid from
  deposits.
- A participant MUST reveal (fact `reveal { amount, salt }`) only after the close, by a one-shot trigger.
- The result is produced by a one-shot trigger after all reveal deadlines:
  `{ v, lot, organizer, closed_at, min_price, bids: [{ deal, commit, amount, salt }], winner, price, sig }`, signed over
  `accord/auction-result/v0\n` ‖ JCS. The winner is the highest revealed bid ≥ `min_price`, on a tie the smaller
  `commit`; the price is its bid. The result is in the data of the facts `won` (to the winner) and `lost` (to the others
  who revealed). The participant's agent MUST verify the signature, the reveals, the rule and its own bid.
- The sale to the winner is a deal of the sphere: the amount due is the price from the result less the bid deposit (the
  deposit is credited). In the winner's deal the organizer submits `bought` when the winner has locked the balance;
  `credited` when the sale has gone through (the bid deposit goes to the organizer); `settled` when it has fallen
  through (the bid deposit goes back).
- Reserve (`reserve: n`, part of the signed result): after the winner, the next `n` bids in order get
  `reserve` instead of `lost`. The plan: for a bid with `reserve` the bid deposit goes back by
  `reveal_ms + (n + 1) · pay_ms` if there is no `bought` and no `credited`; the rules "won and did not purchase" and
  "purchase deadline without won" do not apply to it. If the purchase by the winner (or the previous reserve) has not
  started by its deadline or has fallen through, the organizer MAY submit, in the deal of the next one,
  `won { result, after }`, where `after` is the deals before it in the result order; the agent MUST check that it is the
  same result and order. The price is its bid, and the bid deposit is credited (`bought`/`credited`/`settled` as for the
  winner). After `credited` the organizer SHOULD submit `lost` to the remaining reserves. A `reserve` mark out of the
  result order is a violation for the arbiter (`auctionFindings`).
- **Points** (`score`, only with `reverse` and `max_price > min_price`, ADR 0167): `{ price, criteria: [{ name, weight, best, worst }] }`, up to 16 criteria, the weights with `price` are 10000 in all. A bid has `values` — an integer for each criterion, not worse than `worst`;
  they are in the digest (`hashId({ lot, amount, salt, values })`) and in `reveal`. The points are the sum of ⌊weight · 10⁶ · part⌋, where the part is `(max_price − amount) / (max_price − min_price)` for the price and `|value − worst| / |best − worst|` for a criterion,
  1 at most. More points win; then the lower price, then the smaller `commit`.
- **Several winners** (`winners`: 1…16): the first `winners` bids in order get `won`; the place of a bid is its number in the order from zero. The reserve follows them. A place whose purchase has failed is offered to the next one in the reserve: `won { result, after, slot }`, `after` — all the bids ahead
  of it. The purchase deadline of the n-th buyer of a place is `reveal_ms + n · pay_ms`. The facts `bought`, `credited`, `settled` concern the place of that deal.
- **Admission**: a bid MAY have `evidence` in its terms, sealed for the organizer: what the lot requires. Without `open` the organizer refuses such a bid at once. With `open: true` it MUST accept it and mark it: `refused: <reason>` in the bid of the signed result; such a bid does not take part, and its fact is
  `refused { result }` instead of `lost`. The bid deposit goes back at the purchase deadline, until then the refusal can be disputed; the arbiter compares the lot, the reason and `evidence`. `refused` without `open` makes the result invalid.
- `score`, `winners` and `open` are part of the signed result; a participant MUST compare them with the lot it has seen.
- **One owner — one competitor** (`one_per_group: true`, ADR 0168): a bid in the result may have `group`, the same mark for bids the organizer has found to be of one owner. In the result order only the first bid
  of a group takes part; the others are `lost` and their deposits return. How the organizer knows is up to the sphere; a bidder who disagrees disputes.
- **Parts of the price** (`parts: [{ name, count }]`, only with `reverse`): `values` of a bid has the price of each part, a positive integer; a bid whose `amount` is not Σ `count` · `values[name]` does not take part.
- **Judges** (`judges: { dids, ms }`, ADR 0168) give the values of the criteria marked `judged: true`; such criteria are not in `values`. They work between `closes_at` and `closes_at` + `ms`, and the reveal starts after that.
  A judgement is `{ judge, values, sig }`, signed over `accord/bid-judgement/v1\n` ‖ JCS `{ organizer, lot, commit, judge, values }`. The organizer MUST submit the fact `judged { judged: [...] }` in the deal of each bid
  before the reveal, and put the same judgements in the result (`judged` of a bid). Only judges who have judged every bid that was not refused count; the value of a criterion is their average rounded down. If there are none, nobody wins.
  A bidder MUST check that its `judged` came before its `reveal` and is the one in the result; otherwise it is a violation for the arbiter. The organizer MUST NOT tell the judges who has made a bid.
- Restart: after connecting, the organizer and the participant MUST re-read the snapshot of their open auction deals and
  set the one-shot triggers again (result, purchase deadline, reveal). A repeated event MUST NOT change the outcome.
  This is a general rule for any party to a deal that acts on events: after connecting, take a snapshot of open deals
  (lines, facts, role deposits with a proven lower bound); a repeat is harmless.
