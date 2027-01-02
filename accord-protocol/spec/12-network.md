# 12. Accord Network

Status: **v0**, draft. Implementation: `accord-chain`. Decisions: ADR 0009 (money, shielded wallets, escrow), ADR 0010
(the network), ADR 0019 (signatures), ADR 0023 (audit).

## Purpose
The network where money lives: issuers' currencies, transfers, escrow under agreements (section 05), stakes,
shielded wallets, document uses (section 09). It has no token of its own and no fees. Blocks are confirmed by
accredited organizations; a block is final at the moment it is decided.

## Terms
- **Transaction** (tx) — a record signed by a participant, containing an action.
- **Block** — an ordered set of transactions with the network time and the hash of the state after it.
- **Network time** — the block time, ms. All deadlines and conditions are counted by it, not by a node's clock.
- **State** — the result of executing all blocks from genesis. Any node MUST get the same state from the same blocks:
  only integers and network time, no node clocks and no randomness.
- **Validator** — an organization accredited on the network with the `validator` role.

## Genesis
`{ v: 0, chain, ledger, time, accreditors, council?, accreditations, params, audit? }`
- `chain` — the network's name, included in every signature of a transaction, vote and proposal. It is **bound to the genesis**:
  `name.h`, where `h` is the first 32 hexadecimal digits of the SHA-256 of JCS(genesis with `chain` = `name`). A node MUST NOT start
  with a genesis whose name is not bound, and a client that knows the network's name checks a genesis taken from any node.
- `ledger` — the did by which agreements name the network in the payment plan (`plan.ledger`, section 05).
- `accreditors` — the network's first accreditors: only they change accreditations, by votes (§Council); their transactions are not limited.
- `council` — `{ k, wait_ms }` (§Council). If absent: `k = ⌊n/2⌋ + 1`, `wait_ms` = 7 days.
- `accreditations` — `[{ subject, roles, until }]`: the first validators, issuers, verifiers.
- `params` — `{ tx_ttl_ms, max_drift_ms, limits: { none, person, organization } }`, where a limit is `{ burst, per_min }`.
  Default v0 values: `tx_ttl_ms` 600 000, `max_drift_ms` 2 000, limits `none` 2/2, `person` 10/10,
  `organization` 120/600.
- `audit` — auditors by jurisdiction `{ jurisdictions: [{ code, members: [{ did, name, keyset, url? }], k, currencies }] }`
  (section 11 §Jurisdictions). If absent, copies are not needed.

## Transaction
`{ v: 0, chain, from, type, body, at, sig }`, signed with the key of `from` over `"accord/tx/v0\n"` ‖ JCS({ v, chain, from, type,
body, at }). The transaction id is the hash (JCS) of the whole transaction including the signature.

A transaction is **accepted for execution** if, in this order:
1. its form and signature are valid, `chain` is this network, and there are no extra fields; the signature is checked
   against the sender's key rotations known to the **network** (§Key rotation), not to the node's memory: a signature by a
   set that the network already knows to be rotated out is not accepted. The size is no more than 512 KiB;
2. no transaction with the same id is among the accepted ones (`duplicate`);
3. `at ≤ block time + max_drift_ms` and `block time − at < tx_ttl_ms` (`expired`) — strictly: at the moment `at + tx_ttl_ms`
   the acceptance entry has already been forgotten (§Block execution), so the transaction itself is no longer valid;
4. the transaction limit allows it (§Transaction limit, `rate_limited`).

A transaction that is not accepted (1–4) leaves no trace in the state and MUST NOT be in a block: a block with such a
transaction is not valid. The node refuses it to the sender at once.

An accepted transaction is remembered until `at + tx_ttl_ms` (a repeat is rejected) and is executed. A failed execution
**changes nothing** except the limit spent and the "accepted" mark. The result of each transaction — success or a refusal
code — is part of executing the block.

**Refusal codes:** `bad_request`, `duplicate`, `expired`, `rate_limited`, `forbidden`, `not_found`, `conflict`,
`too_early`, `insufficient_funds`, `no_reserve`, `over_reserve`, `double_spend`, `bad_proof`, `internal`.

### Transaction types
| Transaction | Who | What |
|---|---|---|
| `keys.rotate` `{}` | anyone | announce a rotation of one's keys to the network (signed with the new set, §Key rotation) |
| `accredit` `{ subject, roles, until }`, `unaccredit` `{ subject }` | the council | roles of organizations (§Council) |
| `council.change` `{ accreditors, k, wait_ms }` | the council | another council (§Council) |
| `council.vote` `{ decision }`, `council.withdraw` `{ decision }` | an accreditor | a vote for an open decision, a vote taken back (§Council) |
| `passport.bind` `{ credential, disclosures }` | holder | bind a passport to an account (limit) |
| `passport.enroll` `{ credential, disclosures, secret_hash }` | holder | enroll a passport in the anonymous limit list |
| `passport.revoke` `{ id }` | verifier | revoke a passport it issued |
| `reserve.attest` `{ issuer, currency, amount, until }` | `reserve` role | attest an issuer's reserve |
| `issue` `{ currency, amount, to }` | issuer | issuance to an open account |
| `redeem` `{ currency, amount, issuer }` | anyone | redemption at any issuer of this currency |
| `redeem.paid` `{ id }` | issuer | the payment for a redemption has been made |
| `clearing.settle` `{ currency, amount, payer }` | receiving issuer | clearing between issuers is settled |
| `issuer.succession` `{ issuer, successor, currency, amount }` | the council | decision: an issuer's position passes to a successor |
| `issuer.assume` `{ id }` | successor | the position is transferred, the reserve covers it |
| `transfer` `{ currency, amount, to }` | anyone | transfer |
| `stake.lock` `{ currency, amount, beneficiary, purpose, terms? }` (`purpose` — a string of up to 64 characters), `stake.resolve` `{ id, action }` | owner / beneficiary | stake |
| `stake.add` `{ id, amount }`, `stake.promise` `{ id, root, total }` | owner | §Reserve behind promises |
| `stake.accuse` `{ id, amount, to, reason }`, `stake.answer` `{ id, accusation, text }`, `stake.vote` `{ id, accusation, guilty }` | beneficiary or judge / owner / judge | §Judged stake |
| `validator.equivocation` `{ votes: [vote, vote] }` | anyone | proof of a validator's equivocation (§Equivocation) |
| `escrow.open` `{ agreement }`, `escrow.fact` `{ fact }`, `escrow.deposit` `{ agreement, amount, role? }` | parties | open escrow (section 05) |
| `document.use` `{ tag, after? }`, `document.register` `{ tag, holder, transfers }`, `document.transfer` `{ tag, issuer, to }`, `document.revoke` `{ tag }` | holder / issuing party | documents (section 09) |
| `shield.mint`, `shield.deposit`, `shield.transfer`, `shield.withdraw`, `shield.redeem` | issuer / anyone | shielded wallets |
| `shield.escrow.open`, `shield.escrow.deposit`, `shield.escrow.fact`, `shield.escrow.claim` | role keys | shielded escrow |
| `shield.escrow.move` | a role key in the destination deal | line move (§Line move) |
| `shield.escrow.spend` | a role key in the destination deal | spending by power of attorney (§Spending by power of attorney) |
| `tax.rate` `{ currency, rates, treasury }` | the tax authority of the currency's jurisdiction | the rates of tax in a deal (§Tax in deal) |
| `vote.open` `{ ballot, title, options, close_at, hidden?, voters?, asset? }` | anyone (the organizer) | open a ballot (§Secret ballot) |
| `vote.cast` `{ ballot, choice \| commit, proof, inputs, proxy? }` or `{ ballot, choice \| commit, deal, min, salt, proxy? }` | a one-time key | a secret vote (§Secret ballot) |
| `vote.reveal` `{ ballot, nf, choice, salt }` | a one-time key | open a hidden vote after the deadline (§Secret ballot) |
| `shield.move.out` | a one-time key (into a deal — a role key of the destination) | hidden move, back to oneself after the deadline (§Hidden move) |
| `review.ticket` `{ escrow, role, subject_role, subject, link, secret_hash }` | a role key | a ticket for a hidden review (§Review tickets) |
| `group.open` `{ group, min, max, decide_at, target?, currency? }` | organizer (passport) | open a threshold group (§Groups) |
| `group.join` `{ group, escrow }` | the group's organizer | admit a shielded deal to the group (§Groups) |
| `group.sum` `{ group, batch, members, proof, inputs }` | the group's organizer | a proof for a batch that "contributions are not below the threshold" (§Groups) |
| `fact.post` `{ topic, values }` | anyone | a common fact (§Common facts) |
| `purse.open` `{ members, rules, change }` | a member's key | open a joint purse (§Joint purse) |
| `purse.change` `{ purse, members, rules, change, votes }` | a one-time key | new members or rules by the votes of the present ones (§Joint purse) |
| `purse.motion` `{ purse, terms, move?, note, close_at, vote }` | a one-time key | a proposal to the assembly of a purse (§Assembly, ADR 0130) |
| `purse.vote` `{ motion, yes, vote }` | a one-time key | a member's vote on it |
| `will.open`, `will.change` `{ will, registry, terms, wait, seal, letters, keys }` | the will's one-time key | make a will, change it (§Will) |
| `will.due` `{ will }` | the registry named in the will | the owner's death is recorded |
| `will.alive` `{ will }` | the will's key or its registry | an objection: the opening stops |
| `will.hand` `{ will, key }` | anyone (a keeper) | the key of the heirs' letters |
| `will.take` `{ proof, inputs, notes[1] }` | a one-time key | an heir's share |

An amount is an integer > 0 in minimal units; a currency is an ISO 4217 code (three capital letters).

## Block
`{ v: 0, chain, height, time, prev, proposer, reveal, next, random, txs, state }`. The **block header** is the same object with `txs` replaced by
the hash (JCS) of the list of transactions; the **block id** is the hash (JCS) of the header (ADR 0064). A state leaf proof
carries the header, not the block: the block's transactions do not travel with it.
- `height` — the previous one + 1; `prev` — the id of the previous block (`null` for the first).
- `time` strictly increases and is not ahead of the checking node's clock by more than `max_drift_ms`. A validator MUST NOT vote for a new
  proposal whose time lags behind its own clock by more than 10 s: otherwise the proposer would hold back deadlines and let
  through what has expired. Blocks already decided or locked are not subject to this.
- A block holds no more than 2000 transactions and 8 MiB; it does not contain two transactions with the same signature.
- `proposer` MUST be a current validator; `reveal`, `next`, `random` — §Random number.
- `state` — the state root after the block (§State root). A node MUST execute the block itself and compare the root.

**Block execution** at block time `T`:
0. The proposer's turn: the new random number and its next commitment (§Random number).
1. Beginning: forget accepted transactions with an expiry ≤ T; forget anonymous limit tags older than the previous minute and
   list roots that stopped being current before the previous minute; remove from the anonymous limit list passports with an
   expiry ≤ T; recompute the conditions of all unsettled escrows (open and shielded) at time T, so that deadlines from
   agreements trigger exactly by the block time.
2. The transactions, in block order.
3. The state's `height` and `time` become those of the block.

**Blocks only when there is work:** a transaction has arrived, or the nearest deadline of some escrow has come (`after`,
`deadline` in conditions). There are no empty blocks by the clock; waiting for a deadline is a single one-shot timer for
the nearest deadline.


## Node consensus
The Tendermint algorithm ("The latest gossip on BFT consensus", 2018) with equal votes.
- **The validator list** for a height is those accredited with the `validator` role in the state after the previous block,
  sorted by did. If an accreditation is revoked, the node drops out from the next block.
- **The proposer** at height h in round r is `validators[(h + r) mod n]`.
- **A proposal** is `{ v: 0, chain, height, round, valid_round, block, proposer, sig }`, signed over
  `"accord/proposal/v0\n"` ‖ JCS({ v, chain, height, round, valid_round, block: block id, proposer }).
  For a new block (`valid_round` = −1) the block's `proposer` MUST be the proposer of the round: nobody opens a secret out of turn.
- **A vote** is `{ v: 0, chain, kind: prevote | precommit, height, round, block | null, validator, sig }`, signed over
  `"accord/vote/v0\n"` ‖ JCS(without `sig`).
- **A quorum** is `⌊2n/3⌋ + 1`; "at least one honest" is `⌊(n − 1)/3⌋ + 1`.
- **A decision** `{ height, round, block, precommits }` is valid if precommits for this block in this round are signed by
  different validators from the list, no fewer than a quorum. The network works as long as more than 2/3 are honest and live.
- **Validator memory (ADR 0105).** A validator MUST write its vote or proposal, together with the locked block
  (`locked`, `valid`), to disk before sending it. After a restart it continues the height from the same round, and at a step
  where it has already voted it repeats the recorded vote. If a vote is recorded at a height ahead of its blocks, it
  MUST NOT vote before that height.
- **What starts a height.** Only a message of a current validator with a valid signature makes a node start a height, catch up
  or keep a message for a later round (no further than 64 rounds ahead). A decision is checked before the proofs of the block it
  is about, and only the fact that a block is valid is remembered, never that it is not.
- **A new link.** After introducing themselves, nodes send each other the waiting transactions and their own messages of the
  current height: what was sent while there was no link is otherwise lost.
- Round timeouts (v0: proposal 1500 ms, vote 800 ms, increase per round 400 ms) are one-shot, not periodic.

## Equivocation
**Equivocation** is two signed votes by one validator with the same `chain`, `kind`, `height`, `round` and different
`block` (`null` is also a value). This is the only way to get two decisions at one height, so it is punished.
- **The validator's stake** is a `stake.lock` with `purpose: "validator"`; the beneficiary MUST be one of the network's accreditors
  (otherwise seizure would return the money to the validator itself: `bad_request`). The council SHOULD
  accredit a validator only with such a stake; this is the council's own rule, and the network does not enforce it.
- **The proof** is submitted by anyone with the `validator.equivocation` transaction. The network checks both votes itself
  (signatures, one network, one step, different blocks); a vote by a key set whose rotation declared a leak is not a proof, since
  a thief can make it: `bad_request` if it is not a proof; `conflict` if this
  equivocation has already been proven.
- **The outcome**, in one block: the `validator` role is removed from the validator (from the next height it is not in the
  list); all its validator stakes in the `locked` state are seized in favor of the beneficiaries (`slashed`). If there is
  neither a role nor a stake — `not_found`. The proof is written to the state (`["equivocation", key]`).
- **Who notices.** A node that receives from a validator a second vote at the same step for a different block MUST send
  `validator.equivocation` at once (on the event, not on a timer); the first vote is the one counted.
- There is no reward for the reporter in v0.

## Council
The accreditors of the network decide together (ADR 0177): who has which role (`accredit`, `unaccredit`), who takes over the position of a departed issuer (`issuer.succession`), who is in the council (`council.change`).
- **A decision needs `k` votes of the present accreditors.** The first such transaction opens a decision with its sender's vote; its id is the id of the transaction. Another accreditor votes with `council.vote` or by sending
  a transaction of the same type with the same body (compared as JCS). A second vote of the same accreditor — `conflict`. With `k = 1` the decision is carried out at once, nothing is opened.
- The network MUST refuse the first vote if the decision could not be carried out now, and checks it again at the last one: if it fails then, that vote is not counted.
- **Carried out** in the block of the `k`-th vote. Only `council.change` waits: it is in force at the beginning of the first block with time ≥ the time of the `k`-th vote + `wait_ms` (of the present council), if at that
  moment it still has `k` votes of the present accreditors; otherwise it is rejected.
- **A vote can be taken back** with `council.withdraw` while the decision is open or waiting. A waiting decision left with fewer than `k` votes, and any decision left with none, is rejected. So an owner whose key was stolen
  rotates it (section 01: the thief of the working keys cannot), takes back the votes given with it, and the council stays as it was.
- A vote of an accreditor that is no longer in the council does not count. A decision that has not gathered its votes within 14 days is rejected. One accreditor MUST NOT have more than 100 open decisions (`conflict`).
- **What a council can be:** from 1 to 32 different accreditors, `k` more than a half of them, and with three or more at least one fewer than all: otherwise one lost key would stop the council for good. `wait_ms` — from 0 to
  90 days. A genesis with another council is not valid.
- A network for more than a demonstration SHOULD have at least three accreditors that do not depend on each other, and `wait_ms` of at least 7 days. If more keys are lost than the council can do without, the network has no way
  out of it by itself: the remedy is a new genesis.
- The speed of a revocation does not depend on the council: everyone who trusts an accreditor follows its journal (section 09) and stops accepting what it has revoked at once, on its word alone.
- The event `council { id, type, state: "open" | "waiting" | "done" | "rejected", votes, at }` goes to everyone: a change of the council is seen before it is in force. `GET /council` → `{ accreditors, k, wait_ms, decisions }`.

## Transaction limit
Each transaction spends one unit of the sender's allowance of transactions. The allowance is `burst` and refills evenly at
`per_min` per minute; it is counted in thousandths of a transaction at the moment of the transaction:
`allowance = min(burst·1000, previous + ⌊(T − previous time)·per_min·1000 / 60 000⌋)`; the transaction passes if the allowance ≥ 1000.
- Whose limit: an accreditor has no limit; a bound valid passport sets the limit (the limit key is the passport
  `issuer#id`, so two accounts with one passport share one allowance) as long as the verifier that issued it is accredited;
  an accredited organization gets `organization`; everyone else gets `none`.
- A `person` passport gives `person`, `organization` and `vehicle` give `organization`; the passport claim
  `ops: { burst, per_min }` sets its own limit.
- The limit does not concern amounts.
- **Role keys of a shielded deal** (they have no passport) spend the allowance of the deal itself: 32 transactions for facts,
  deposits and claims (`shield.escrow.fact`, `.deposit`, `.claim`).
- **Anonymous limit** — §Anonymous sender.

## Accreditation and passports
- `accredit` replaces the subject's roles (unique, in order) and term; `unaccredit` deletes the accreditation.
  Roles in v0: `validator`, `issuer`, `verifier` (passports), `reserve` (attests issuers' reserves). A role is in force while `until` > network time.
- **A passport** (section 09) is accepted if the signature is valid, `subject` is the sender, it was issued by a `verifier`
  accredited on the network, it has not expired, it has not been revoked, and the disclosed claims are from the passport.
- `passport.revoke` is available only to the verifier that issued it; the revocation key is `issuer#id`.
- **If a verifier has lost its accreditation** (`unaccredit`, or `until` has passed), its passports stop giving a limit, and
  those enrolled in the anonymous list leave it at the beginning of the next block (like expired ones): the previous list
  roots are invalid.

## Key rotation
- The network keeps participants' key rotations in its state: the leaf `["key_rotation", did]` holds
  `[{ id, time, leaked }]` — the hashId of each rotation record, the time of the block that recorded it, and whether a leak was
  declared. It learns of a rotation from the signature of an accepted transaction (section 01). The history in the signature MUST
  continue the one known to the network (otherwise `bad_request`); a participant has at most 64 rotations.
- **Everything the network checks is checked against these rotations** — transactions, votes, proposals, passports, agreements,
  facts, meeting proofs, deal key bindings — and never against the memory of the process: nodes that had heard different things
  would otherwise diverge in the root. Transactions, votes and proposals are live: a set the network knows to be rotated out is
  not accepted; the rest is checked as of the time it carries (section 01 §Signatures by a former set).
- **The network is the clock of rotations.** The time of a rotation for everyone is the time of its block, not `at`. The rotations come
  in the snapshot and as the event `keys { did, rotations }` of the subscription; participants use them instead of what they
  heard from signatures. If the key history has forked, the branch recorded by the network is the right one.
- `keys.rotate {}` announces a rotation when there is nothing else to send: after rotating a key that may have leaked, a
  participant SHOULD send it at once, and then nothing more can be done on the network with the previous set. A verifier
  and a validator MUST do so.

## Issuers' money
- **Reserve.** `reserve.attest` from an organization accredited with the role `reserve` (a verifier of passports has no such right): the issuer holds `amount` of the national currency until
  `until`. A new attestation replaces the previous one.
- **An issuer's position** in a currency is `{ position, issued, redeemed }`: issued minus redeemed at it, adjusted for
  clearing.
- **Issuance** (`issue`, `shield.mint`) — only an accredited issuer, with a valid reserve and
  `position + amount ≤ reserve` (`no_reserve`, `over_reserve`).
- **Redemption** (`redeem`, `shield.redeem`) — at **any** issuer of this currency (it has a reserve or a position in it;
  otherwise `forbidden`). The money leaves circulation, that issuer's position decreases, and a claim appears:
  `{ issuer, currency, amount, holder | claim, paid_at: null }`.
  The issuer pays outside the network and confirms with `redeem.paid`.
- **Clearing.** An issuer that has redeemed money issued by others goes negative. When another issuer has transferred the
  national currency to it from its own reserve, the receiver confirms `clearing.settle { payer }`: its position grows and
  the payer's position decreases; both must have such a claim and such a position.
- **One currency for all issuers (ADR 0009, 0068).** `¤THB` from different issuers is indistinguishable: a note in a
  shielded wallet holds only the currency code. An issuer tag in the note would link transfers and split money into grades.
- **Issuer successor (ADR 0068).** An issuer leaves (by itself, through revocation of accreditation, in bankruptcy), but its
  money stays in circulation. Its position is an obligation, and together with the reserve it passes to a successor:
  - `issuer.succession { issuer, successor, currency, amount }` — a decision by the council; `successor` is an
    accredited issuer, and the position of `issuer` is at least `amount`;
  - `issuer.assume { id }` — the successor confirms that it has received the reserve outside the network. The network moves
    `amount` from the departed issuer's position to the successor's position if the successor's valid reserve covers the new
    position (`no_reserve`, `over_reserve`). A repeat — `conflict`;
  - the position can be handed over in parts and to several successors; the sum of positions does not change.
- **Shortfall.** A departed issuer's position that nobody has taken over is visible to everyone on the network: that much
  money is in circulation without a reserve. It can still be redeemed at any issuer, and the claim on the departed one stays
  in clearing. Who covers a shortfall beyond the issuer's stake (section 06: seizure) is decided by law and the regulator
  (insurance, a guarantee fund). An issuer SHOULD keep the reserve separate from its own funds, so that in bankruptcy it
  passes to the successor in full.
- **Invariant:** the sum of the issuers' positions in a currency MUST equal all the money of that currency on the network:
  open accounts, locks and deposits of open escrows, stakes and money in shielded wallets.

## Issuer account (ADR 0102)
There is no separate "bank payment" mode: a bank takes part in settlement as an issuer. It keeps clients' accounts in the
national currency itself, outside the network. The messages are envelopes to the issuer (section 10).
- **Payment from an account** — `issuer.fund { amount, currency, to }` → `issuer.funded { tx, sealed? }` (`sealed` — the slip of the note, §Light wallet). `to` is the client's
  shielded address. The issuer MUST first debit `amount` from the account of the envelope's sender, then issue exactly that
  amount to `to` (`shield.mint`). If the issuance did not go through, the issuer MUST return the amount to the account — but only when it knows that it
  did not: if the answer was lost, the outcome is learned from the network (the transaction either appears before it expires, or
  never will).
  Errors: `insufficient_funds` (not enough in the account), `limit`, `bad_request` (it does not issue this currency).
- A party that pays from an account asks to issue only the shortfall for the lock or deposit. It MUST wait for the issuance
  in its wallet and only then lock.
- **Withdrawal to an account** — first `shield.redeem` at this issuer, then `issuer.cashout { sealed }` with `{ redemption, secret }` sealed for the issuer →
  `issuer.cashed { amount, currency }`. The issuer MUST check that:
  - it has the redemption `redemption`;
  - it has not been paid yet (`conflict`);
  - `sha256(secret ‖ did of the envelope's sender) = claim` (`forbidden`): the secret is of no use to anyone else.

  It then credits the amount to the sender's account and marks `redeem.paid`. For a redemption the issuer has not
  seen yet, it waits through the subscription to its own account until a one-shot deadline, without polling (`not_found` at
  the deadline).
- The view of the issuer's account (`redemptions`) includes `claim`.
- What the issuer sees: the client, the amount and the time of issuance or withdrawal. It does not see where the money went.

## Securities (ADR 0091)
- **Asset code.** For money it is an ISO 4217 currency code, for a security an ISIN (ISO 6166) with a valid check digit.
  Everything else is the same: transfers, shielded wallets, escrow, deposits with a hidden condition, groups by amount. The
  unit of a security is one security (there are no fractions).
- **Depository** — the accreditation role `depository`. Only a depository issues securities, and only an issuer issues money
  (`forbidden`); a reserve attestation for a security is accepted only for a depository (`bad_request`).
- **The reserve of a security** is the number of securities, confirmed by a verifier, on the depository's nominee holder
  account in its register. The position, issuance beyond the reserve, redemption, clearing between depositories and the
  successor work as for money (the section above). Redemption at a depository is a transfer of the security in the register
  to the owner's name, outside the network.
- **Buying and selling** is a deal with two assets (ADR 0087): the buyer locks money for the seller, the seller makes a
  deposit in securities with a hidden condition; both payouts are released by one condition. The network does not see which
  security, how many, or at what price.

## Transfers and stakes
- `transfer` moves money from the sender's open account (`insufficient_funds`).
- `stake.lock` locks an amount in favor of `beneficiary` (for example, an arbiter's stake with an accreditor, section 06).
  `stake.resolve { id, action: release | slash }` — only by the beneficiary and only once: `release` returns it to the
  depositor, `slash` gives it to the beneficiary. With `terms` — §Judged stake.

## Judged stake (ADR 0165)
`terms: { judges, need, answer_ms, decide_ms, hold_ms, backs? }` in `stake.lock`: from 1 to 16 different participants, neither the owner nor the beneficiary among them; `need` — more than a half of them; the times are up to 366 days. A stake with `purpose: "validator"` MUST NOT have `terms`.
- **Accusation**: `stake.accuse` by the beneficiary or a judge; `amount` — how much to take (no more than is there), `to` — whoever has suffered, not the owner, `reason` — up to 2000 characters. One at a time.
- **Answer**: `stake.answer` by the owner, once, within `answer_ms`; `text` — up to 2000 characters. `accusation` — the id of the operation of the accusation.
- **Votes**: `stake.vote` by a judge, once, after the answer or after `answer_ms`. As soon as `need` judges say `guilty: true`, the amount goes to `to` and the rest stays locked; if nothing is left, the state is `slashed`. As soon as `need` can no longer be
  gathered, the accusation is dismissed. `answer_ms` + `decide_ms` after the accusation it lapses.
- **Return**: `stake.resolve` with `release` by the owner or the beneficiary starts `hold_ms`; then the rest goes back to the owner, but not before the end of an open accusation. `slash` MUST be refused.
- Every change is the event `stake` for the owner, the beneficiary, the judges and whoever has suffered. The deadlines are one-shot triggers.

## Reserve behind promises (ADR 0169)
Whoever owes to many at once — an insurer, a bank, a guarantee fund — does not lock the whole sum for each: `backs: { min_bp, every_ms }` in `terms` makes the stake a reserve. `min_bp` — from 1 to 10000, the share of all
promises in basis points that it covers at least; `every_ms` — how often the owner states them.
- `stake.add` tops the stake up from the owner's open account.
- `stake.promise { root, total }`: the sum of all promises in the currency of the stake and the root of the tree below. The network MUST refuse it if `amount × 10000 < total × min_bp`. It keeps `promised { root, total, at }`.
- Both MUST be refused without `backs`, from anybody but the owner, and once the return has been asked for. `stake.resolve` MUST be refused while `promised.total` is above zero.
- **Tree.** A leaf is `hash({ promise: { deal, amount, salt } })` with the sum `amount`: `deal` — the id of the deal with the promise, `salt` — 16 random bytes, new in each statement. The leaves are in the order of their hashes.
  A node of `l` and `r` is `hash({ promises: [l.hash, l.sum, r.hash, r.sum] })` with the sum `l.sum + r.sum`; an odd last one goes up as it is. Without promises the root is `hash({ promises: [] })`.
- **Proof.** `accord.promise { deal }` from a party of the deal → `{ proof: { root, total, amount, salt, path: [{ side, hash, sum }] } | null }`. The holder checks that `amount` is not less than what it was promised, that every `sum` is a
  whole number not below zero, and that the path leads to `promised` of the stake, taken by a proof of the state.
- **Before a deal** the agent MUST check the stake by a proof of the state: the owner, the currency, that it trusts the beneficiary and all the judges, that `min_bp` and `every_ms` are not weaker than it requires, that it is locked and not
  being returned, that `promised.at + every_ms` has not passed, and that `amount` less an open accusation covers `total` with the new promise.
- The owner MUST NOT take the money for a promise before the network has accepted a statement with it. The agent MUST check its promise after that and once more when `every_ms` of the statement runs out.
- A statement without the promise, or no statement in time, is a ground to accuse: the deal and the statement are the evidence.
- The path shows the sums of the neighbours without saying whose they are; `total` after each deal shows its size. An owner SHOULD state several changes together.

## Open escrow
Under a signed agreement with a payment plan (section 05); the network sees the amounts and the parties.
- `escrow.open { agreement }` — the agreement is complete (section 04), the plan has no errors, `plan.ledger` is this
  network, the sender is the payer; no escrow has been opened for the agreement yet. The plan's amount is locked; the time
  of opening is `funded_at`.
- `escrow.fact { fact }` — from a party to the agreement; the fact is checked (section 05); the time of receipt is the block
  time. A repeat of the same fact changes nothing.
- `escrow.deposit { agreement, amount, role? }` — a party's deposit in its role.
- **Conditions** use the language of section 05 at network time. After every transaction on an escrow and at the beginning of
  every block:
  1. if nothing has been paid out yet and `refund_all` holds, everything is returned: deposits to those who made them, the
     rest to the payer; the escrow is closed (`refunded`);
  2. otherwise, for each unpaid payout: `release` holds — the amount `min(amount by the plan and facts, what is left)` is
     paid out, for `from_deposit` — no more than what is left of that role's deposit; `cancel` holds — it is cancelled;
  3. when every payout is paid or cancelled, the remainder is returned: deposits to those who made them (except the roles in
     the ruling's `forfeit_from`), then to the payer; the escrow is closed (`settled`).
- A payout is final.

## Documents
- `document.use { tag, after? }` — record a use by tag (section 09). A tag is used once (`conflict`); with
  `after: { tag, ms }` — only after the use of `after.tag` and no earlier than `ms` after it (`too_early`).
- `document.register { tag, holder, transfers ≥ 1 }` — the issuing party registers a transferable document. Registration is
  kept by the pair (issuing party, tag): someone else's entry with the same tag does not take the issuing party's place; the
  verifying party reads the registration of the document's signer. A repeat by the same issuing party — `conflict`.
- `document.transfer { tag, issuer, to }` — only by the current holder, at most `transfers` times, not to oneself.
- `document.use` can be sent by anyone who knows the tag: the tag can be computed only by someone the document was shown to.
  The entry names the sender (`by`), and the verifying party sees who recorded the use.
- `document.revoke { tag }` — revocation by status tag (section 09, ADR 0039). The network remembers who revoked it and
  when; a repeat by the same one — `conflict`. The network does not check whether the revoking party signed the document:
  the verifying party does that. The event `{ kind: "document", tag, state: "revoked", by }` goes to all subscribers.
- The network knows neither the document nor the holder: only tags (computed by those who have seen the document) and
  holder keys.

## Shielded wallets
Money in a shielded wallet is **notes**; the network stores only their hashes in a tree. The proofs are UltraHonk (circuits
in Noir, `accord-chain/circuits/`; the compiled ones are `circuits/<name>/target/<name>.json`) with zero knowledge.
A proof is made by Barretenberg of the version in `accord-chain/package.json`, with the Poseidon2 transcript (`noir-recursive` target), and is sent as base64url without
the public values. In `inputs`, numbers (`index`, `mode`, `drawn`, amounts) are integers, field elements are hexadecimal.

**Field and hash.** The field is BN254 Fr (modulus `0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001`).
The permutation is Poseidon2 as in Noir and Barretenberg: t = 4, d = 5, 8 full and 56 partial rounds, their constants for BN254 (`poseidon2_permutation` in the
standard library of Noir). The hash `H(xs, tag)` is a sponge on this permutation of width 4: the state is `[0, 0, 0, tag]`; the j-th element
is added to `s[j mod 3]`, the permutation is applied after every third and after the last one; the result is `s[0]`.

| Tag | Value | What |
|---|---|---|
| NOTE | 1 | note: `H([value, asset, owner, rho])` |
| NF | 2 | nullifier: `H([nk, cm])`; of a joint purse: `H([sk, cm])` |
| NODE | 3 | tree node: `H([left, right])` |
| OWNER | 4 | `H([sk])` of a joint purse's common secret (§Joint purse) |
| LINE | 5 | escrow line: `H([cap, asset, escrow, index, recipient, payer, blind])` |
| AMOUNT | 6 | hidden amount of a fact: `H([value, blind])` |
| SECRET | 7 | `H([secret])` of the anonymous limit |
| MEMBER | 8 | list leaf: `H([H(secret), quota])` |
| RATE | 9 | rate nullifier: `H([secret, epoch, k])` |
| VIEW | 20 | viewing key: `nk = H([sk])` |
| AUTH | 21 | the right to spend as a hash: `H([sk])` |
| ADDRESS | 22 | note owner: `H([nk, H([sk], AUTH), will])` |
| WILL | 23 | the heirs of a will (§Will) |
| BLIND | 24 | the blind of a line one puts in: `H([nk, escrow, payout, k])` |
| TAXKEY | 25 | a treasury's key (§Tax in deal) |
| TAXCT | 26 | the ciphertext of a tax sealing |
| TAXARG | 27 | the point where the sealing is checked |
| TAXSEAL | 28 | the secret of a sealing |
| TAXNOTE | 29 | the randomness of a tax note (1) and the mask of its amount (2) |
| TAXTERMS | 30 | the terms of tax of a payout |

Bytes to field: `fieldOf(b)` = SHA-256(b) as a big-endian integer modulo Fr. The currency `asset` is the bytes of the
ISO 4217 code as a big-endian integer. The deal `escrow` is `fieldOf(UTF-8 id)`. A field element in
JSON is `0x` and 64 hexadecimal digits, a number less than the modulus.

**Proof binding (ADR 0105).** In every shielded transaction circuit (`transfer`, `lock`, `claim`, `claimtax`, `move`,
`moveout`, `spend`, `inherit`) the last public input is `binding = fieldOf("accord/proof-binding/v1\n" ‖ JCS({ chain, from, type,
body }))`, where `body` is the transaction body without `proof` and `rl`. A node MUST compute it itself from the received
transaction; it is not in `inputs`. A proof therefore cannot be sent under another name, or with other encrypted notes,
openings or audit copy.

**Wallet key.** `sk = fieldOf(SHA-256(seed ‖ "accord/shielded/sk/v0"))`, where seed is the secret of the participant's first
key set (section 01; it does not change on key rotation). The note owner is `H([nk, H([sk], AUTH), will], ADDRESS)`, where `nk = H([sk], VIEW)` and
`will` is the will the money is under (§Will), `0` — none. A shielded address is `{ did, owner, view }`: `view` — the public keys the notes are encrypted for, X25519 ‖ ML-KEM-1024 (1600 bytes, base64url),
from the seed `SHA-256(seed ‖ "accord/shielded/view/v0")` as in section 01 §Key agreement for encryption, with `"view:" ‖ hex(SHA-256(view))` in place of the did. Every wallet MUST have `view` in its address:
otherwise its absence would tell something. A payer without `view` (a seat, an opening of a line) encrypts for the did, and a wallet MUST try both.
The blind of a line one puts in SHOULD be `H([nk, escrow, payout, k], BLIND)`, `k` — the place of the line in the transaction (4 — the remainder of a line move): the heirs recognize a refund by it.

**The note tree** has depth 48 (up to 2⁴⁸ notes, ADR 0176), like every other tree of the network in this section. Numbers of leaves do not fit into 32 bits. An empty leaf is 0, `Z₀ = 0`, `Zᵢ₊₁ = H([Zᵢ, Zᵢ], NODE)`. The network stores
only the frontier of the tree and appends leaves in order. A proof MUST refer to a root that the tree has had at some
point (the network remembers all roots).

**A note for a recipient** is `{ epk, kct, nonce, ct }`: the core's hybrid key agreement (X25519 + ML-KEM-1024, section 01,
`info` = "note"), AES-256-GCM over the JSON `{ value, currency, rho, owner }`. The recipient is not named: a wallet
recognizes its notes by trying to decrypt each new one.

**The transfer circuit** (`transfer`) has up to two notes in and two out. The public values, in order:
`root, nf[2], cm[2], pub_in, pub_out, asset`, then `binding`. It proves: the input notes with a non-zero amount are in the
tree with the root `root` and belong to the owner of `sk`; `nf` are their nullifiers; `cm` are the output notes;
`input + pub_in = output + pub_out`; if `pub_in` or `pub_out` is not 0, the currency equals `asset`.

The `shield.*` transactions have the body `{ proof, inputs, notes[2], … }`, where `inputs` are the circuit's public values.
In common: the root is known; two different nullifiers, neither of them spent (`double_spend`); the proof verifies
(`bad_proof`). The nullifiers are then remembered and both output notes are appended to the tree.
| Transaction | pub_in | pub_out | Also |
|---|---|---|---|
| `shield.transfer` | 0 | 0 | — |
| `shield.mint` `{ currency, amount }` | amount | 0 | issuer, reserve (§Issuers' money); the recipient is not visible |
| `shield.deposit` `{ currency, amount }` | amount | 0 | debited from the sender's open account |
| `shield.withdraw` `{ currency, amount, to }` | 0 | amount | credited to `to` |
| `shield.redeem` `{ currency, amount, issuer, claim }` | 0 | amount | the holder is not named and presents the preimage of `claim` (SHA-256, hex) to the issuer |

The network tracks the total money in shielded wallets by currency (entry and exit are open); it is part of the issuers'
invariant.

**One-time wallet (ADR 0066).** A shielded address contains the owner's did, and in the opening of an escrow line the payer
is named by this address (§Shielded escrow). When a deal must not be linked to a person, a participant MAY pay from a
one-time wallet:
- the wallet key is a new one-time key, the address is its did and its own note owner;
- money arrives in it by a shielded transfer from the main wallet, so the network does not show from whom;
- the anonymous limit (§Anonymous sender) is under the owner's passport: the main wallet builds the proof, and the counter
  of transactions per minute is shared;
- the audit copy (section 11) is for the owner's transaction: `by` in it is the owner's did and their tag for search by person;
- the remainder and refunds of the deal come to the one-time wallet, and the owner transfers them to themselves from there.
The network does not distinguish such a wallet from any other.
- **After a leak.** The wallet's keys are derived from the first key set and do not change with a planned rotation. If the secret
  may have been stolen, the owner MUST move the money to an address derived from the new set: a rotation alone does not close the
  former wallet. Lines of open deals are bound to the former address: what is paid out there
  is to be passed on at once. Whoever holds the stolen secret can try to be faster; a refund or a payout that has not come yet is the only
  thing left within their reach.

**Replacing a role key (ADR 0119).** `keys.rotate { escrow }`, signed by the new set of a role key of an open deal, is admitted without a passport and does
not depend on how much of the deal's allowance is left: otherwise whoever holds the former key could use it up. It MUST bring a rotation the
network does not know yet.

## Shielded escrow
"Claimed by whoever is entitled": the network sees the plan's conditions and the roles' one-time keys, but neither amounts
nor people; it only marks which line can be claimed.
- **A payout line** is `H([cap, asset, escrow, index, recipient, payer, blind], LINE)`: the ceiling, currency, deal,
  payout number in the plan, receiving owner, paying owner, randomness. The paying side passes the opening of the line to
  the recipient encrypted (the `openings` field), and the recipient checks it before fulfilling.
  The opening is the JSON `{ escrow, index, cap, currency, blind, recipient: { did, owner, view? }, payer: { did, owner, view? }, cm, tax? }`, encrypted like a note (purpose
  `note`, no AAD). The recipient MUST compute the line from these numbers and compare it with `cm` of the line in the network.
  `copies` (optional, one per line, `null` — none) in `shield.escrow.open` and `shield.escrow.deposit` is the same opening encrypted for one more reader: a side of the deal
  whose money goes to somebody else (a principal, a joint purse; ADR 0147). It gives no right to the money. The network keeps it in the line as `copy` and returns it together with `opening`.
- **The lock circuit** (`lock`) spends up to two of one's own notes and creates change and four lines (an empty line has
  number 99). Public values: `root, nf[2], cm_change, line_cm[4], escrow, line_index[4], total_min, cond`. It proves
  that the input notes exist and belong to the one locking, `input = change + Σ cap`, the paying side in the lines is the one
  locking, `Σ cap ≥ total_min`; if `cond ≠ 0` — `cond = H([min, asset, salt], COND)` and `Σ cap ≥ min` (a hidden deposit
  condition: the currency of the lines and the minimum amount; `min` and `salt` are private, ADR 0087).
- `shield.escrow.open { escrow, plan, keys, proof, inputs, notes[1], openings, copies? }` — `plan` is the open part of the
  plan without amounts `{ payer, payouts[1..8], refund_all, forfeit_from?, dispute_event?, settlement_event?, draw? }`,
  a payout is `{ to, release, cancel?, amount_from?, from_deposit?, from_deposits? }`; `keys` are the role keys. The plan
  MUST pass the checks of section 05; the sender is the payer's key; the payer locks exactly its own payouts
  (without `from_deposit` and `from_deposits`). There must be no other escrow for the deal.
- **The state of a deal** (the leaf `["pescrow", id]`): `{ id, plan, keys, funded_at, facts: [{ fact, received_at }], lines, deposits, done, state, closure, ops, … }`; `state` is
  `locked` or `closed`; `done` — payout number → `released`, `cancelled`, `refunded` or `moved`. A line is `{ payout, funder, cm, state, src_cm, at, mode, opening, pay, copy?, … }`; its `state`:
  `locked`; `released` — to be paid out (`mode` 0); `refundable` — to be refunded (`mode` 1); `claimed`.
- **Checking against the agreement.** The network does not see the agreement: each party MUST check the `plan` and `keys` of
  the shielded escrow against `terms.payment` of its agreement (the `opened` event). If they do not match (someone else's key
  in the arbiter role, a different plan), this is not its deal: the party does not fulfill it and makes no deposit. Only the
  participants of the deal know its number (the agreement id), so only a participant can take it earlier; an honest party
  does not recognize such a deal and negotiates again.
- `shield.escrow.deposit { escrow, role, … }` — a role key locks the payout lines backed by that role
  (`from_deposit: role`) or by any role (`from_deposits`); a role backs one payout once. `total_min` is the
  open lower bound of the deposit for the `deposited` condition; `cond` (non-zero) is a hidden condition that the deposit
  provably meets: the `deposit` event carries it, and the `deposited` condition with `commit` counts only such deposits.
- `shield.escrow.fact { fact, openings? }` — the fact is signed with the key of its role; the meeting proof in it is
  checked at network time, with `peer` = the key of the fact's role (section 05). An amount in a fact is
  `H([value, blind], AMOUNT)`.
- **Conditions** work as in open escrow, at network time. When a payout is due, its line is marked "to be paid out" (with the
  hash of the amount from the `amount_from` fact, otherwise 0 — the whole line); if there are several lines (deposits of
  several parties), the line of the role from the ruling's `forfeit_from` pays, otherwise the first one, and the others are
  "to be refunded". On cancellation or refund it is "to be refunded".
- **The claim circuit** (`claim`): the public values are `escrow, index, line_cm, mode, src_cm, cm_pay, cm_rest,
  drawn, pay_seen, rest_seen` (in `claimtax` the last three come after `tax_cm, cm_tax`).
  `mode = 0` (payout): the recipient gets `min(cap, the amount from src_cm)`, or `cap` if `src_cm = 0`; the remainder goes
  to the paying side. `mode = 1` (refund): everything goes to the paying side. Who gets it is fixed in the line.
- **Both notes are fixed by the line (ADR 0132),** whoever claims it: `rho = H(blind, line_cm, side; RHO)` (tag 18), side 1 — the payout, 2 — the remainder;
  `pay_seen`, `rest_seen` = the amount of the note + `H(blind, line_cm, side; SEEN)` (tag 19) modulo the field. Each side of the line MUST compute its note from the opening and not depend on the
  encrypted part. `drawn` = 1 exactly for a payout to the role under `draw`: the randomness of that note is free. The network MUST check `drawn`.
- `shield.escrow.claim { escrow, line, proof, inputs, notes[2] }` — the line is in the required state, `mode` and
  `src_cm` are as marked by the network; both notes are appended to the tree; a line is claimed once. With `mode = 0` the
  network remembers `pay = cm_pay` in the line — the recipient's payout note (section 11 §Turnover report).
- **Closing:** all lines are claimed and every payout is resolved → the closure certificate (section 07, v1) — roles by
  their deal keys, without amounts; a role under `draw` — the drawn key, or absent if there was no draw. Validators sign it and send out the signatures (`closure_sig`).

## Drawing a role (ADR 0122)
A role MAY be left open in a shielded escrow until a dispute: `draw: { role, keys }` in the plan, `keys` — from 1 to 16 different deal keys of the candidates.
- The role MUST be in `keys` of the escrow (its key there is only a seat, section 06) and MUST NOT be the payer; no candidate's key may be a key of another role. The plan MUST have
  `dispute_event`; a payout to this role has no `move`, and no payout is `from_deposit` of it.
- **Until the draw** nobody holds the role: a fact, a deposit or a review ticket under it is refused, the seat's key included.
- **The request** is an accepted fact `dispute_event`, or a payout to the role becoming due. The draw happens at the start of the **next** block, before its deadlines are applied: the
  proposer of the block with the dispute already knows the number of its own block.
- **The choice:** the keys are sorted; the index is SHA-256(`"accord/draw/v0\n"` ‖ JCS({ random, escrow })), as a big-endian number, modulo their count; `random` is the number of the
  block of the draw (§Random number).
- The event is `{ kind: "drawn", role, key }`. From then on the key acts for the role like any role key. A role is drawn once, and once more after an appeal.
- **The payout** (`mode = 0`) of a line to this role is claimed only by the drawn key: the owner of the line is the seat, whose secret all parties can derive.

## Appeal (ADR 0164)
`draw` MAY have `appeal: { ms, judge_ms }` (up to 30 and 90 days). Then the plan MUST have at least two candidates and exactly one payout to the role.
- **The wait.** The first `ruling` of the drawn key is kept, and the deal **stands still** until the time of the ruling + `ms`: the conditions are not applied, and facts, deposits, and moves of its lines or into it are refused (`conflict`). The event is `{ kind: "standing", until }`.
- **The appeal** is `shield.escrow.deposit` with `appeal: true` by a role other than the drawn one, before `until`: exactly one line, for the payout to the drawn role, `total_min` no less than the smallest deposit that covered this payout. It is accepted once. Whose payout it is in the plan
  does not matter: the line belongs to the appeal. The event is `{ kind: "appealed", role, key, until, min, lines }`: `key` — whose ruling it is, `until` — now + `judge_ms`. The role is drawn again in the next block, from `keys` without `key`.
- Then only a `ruling` of the new key is accepted; it takes the place of the first one, which is kept in `appeal`.
- **The end** is `{ kind: "stands", outcome, key }`: `null` — nobody has appealed, `ruled` — the second ruling, `lapsed` — `until` has passed without it, the first ruling and the first key stand. The conditions are applied as at the time of the **first** ruling, and then as usual.
- **The fees.** The lines of the payout to the role are claimed by the key of the first ruling, the line of the appeal by the second one. If `lapsed`, the line of the appeal returns.
- The closure has `appealed` — the key whose ruling was replaced, if it was.

## Line move (ADR 0094)
- A payout of a plan MAY have `move: { fact, by }`. After such a fact by the role `by`, the payer of this payout's line
  (whoever put it in) MAY move the line, in whole or in part, into another deal with the `shield.escrow.move` transaction,
  bypassing the wallet.
- It can go only into a deal from `data.moves` of that fact: `[{ escrow, terms }]`, where `terms = hashId({ plan, keys })` of
  the destination deal. The move opens it (`plan`, `keys` with this hash; the signature is by the destination payer's key;
  the lines are exactly its payouts) or makes a role's deposit in one already open with this hash (the signature is by the
  role key).
- The proof (the `move` circuit): the source line was put in by us (the payer's secret), the destination lines are in the
  same currency and with the same payer, the remainder `cap − moved` is a new line of the source deal (the same payout, the
  same recipient); the hidden deposit condition works as in a lock. The network sees hashes, not amounts.
- A line that has been moved counts as claimed; the source deal's payout is resolved further by the remainder. If the payout
  is already resolved (`release`, `cancel`, refund), it cannot be moved (`conflict`).
- A move is a transaction of the source deal (the transaction allowance is the source deal's). The network sees the link
  between the source deal and the destination.
- **Pooled deal.** A payout with `pool: true` is backed by lines moved from many deals by different payers. A plan
  where all payouts are `pool` is opened by the first move, and any key may do it (the right comes from the source deal's
  fact); subsequent moves are added without a role. On a payout **all** lines of the payout go to the recipient; on
  cancellation or refund each goes to its own payer. `pool` cannot be combined with deposits (`from_deposit(s)`) or with an
  amount from a fact.


## Hidden move (ADR 0095)

An ordinary move shows the network from which deal to which the money went. A hidden one does not.

- A payout of a plan MAY declare its move hidden: `move: { fact, by, hidden: { within } }`, `within` — ms > 0.
- The fact `fact` by the role `by` MUST name the destination only by a hash: `data.moves = [{ commit }]`,
  `commit = H(destination deal, terms, salt)` (`terms = hashId({ plan, keys })`). The payer gets the deal, terms and salt
  from the party outside the network. The network rejects a fact without `commit`.
- On accepting the fact, the network takes all locked lines of these payouts out of the deal: the line becomes `claimed`, the
  payout `moved`, and a leaf `H(line, commit, until)` is added to the note tree, `until` = the time of the fact + `within`.
  The parties to the deal get the `hidden` event (the lines, the leaves, their numbers in the tree, the deadline).
- `shield.move.out` (the `moveout` circuit): the line's payer proves that they know a leaf of the tree with their line (the
  leaf is not named) and spends it with the nullifier `H(sk, line)` — it cannot be done twice. The transaction does not name
  the source deal.
  - before `until` — lines into the destination deal (its `escrow` and `terms` are open and MUST match the leaf); the
    destination deal's rules are as for an ordinary move (opening, a role's deposit, a pooled deal); the remainder is a note
    to oneself;
  - after `until` (`back = 1`) — everything is a note to oneself, without lines; the destination need not be known
    (`escrow`, `terms` are zeros): a hash in the fact with no known preimage does not hold the money.
- For each line the network stores its leaf, deadline and destination (`["hidden_line", line]`): a payer who missed the event
  (was switched off, the deal is already closed) finds their leaf by the hash of their line (`GET /hidden?cm=…`). A party
  SHOULD keep its lines that were taken out and, at the move deadline (a one-shot trigger, not polling), claim back to itself
  those that were not moved.
- The result of the transaction is sent to everyone (it is signed by a one-time key). The transaction allowance is the
  destination deal's, if it is already open.

The network does not see the link "source deal → destination": the leaf hides among all the notes of the tree. Only the
destination deal and the time are visible.

## Spending by power of attorney (ADR 0097)
A representative spends the principal's money (section 04 §Deal by power of attorney) within an amount held by the network.
- **An allowance** is a deal where the payer is the principal and the recipient of the line is the representative. Its payout
  declares spending by the recipient: `move: { fact, by, delegate: true }` (not together with `hidden`). Giving it to the
  recipient (`release`) and closing it (`refund_all`) are decided by the plan; the reference one is in the agent (`release`:
  the principal's `give` fact, `refund_all`: the principal's `close` fact; spending — after the representative's `spend`
  fact).
- `shield.escrow.spend` is like `shield.escrow.move` (the same body and the same public inputs, the destination deal is from
  `data.moves` of the latest fact `fact` by the role `by`), but the proof is by the line's **recipient** (the `spend`
  circuit): they know the recipient's secret; the line's payer (`owner`) passes into the destination lines and the remainder
  unchanged. The network MUST reject `spend` on a payout without `delegate`.
- The destination lines and the remainder are the payer's money: refunds on them (cancellation of the destination deal,
  closing of the allowance) are claimed by the payer. So that the payer knows them, the transaction carries openings for the
  payer too: `copies` (one per destination line) and `rem_copy`, encrypted for the payer's did; the network
  stores them in the line as `copy` and returns them in events together with `opening`.
- It is not possible to spend more than the line (the remainder is non-negative in the proof); where to spend is named by the
  representative's fact, and that may include a deal where they themselves are the recipient. The limit is therefore the
  amount of the allowance; the principal sees each spend (the `moved` event) and closes the allowance with a single fact.
- An allowance opened under a power of attorney (section 04 §Deal by power of attorney) SHOULD be closed by the principal's
  agent at the moment the power of attorney is revoked by any of its signers, on the `document` event in the network
  subscription; a revocation that happened while the agent was offline is found by a one-time check on connecting
  (`/revocations`), not by polling.

## Joint purse (ADR 0127)
Money of several participants that is spent only by votes. The network counts the votes; members, amounts and limits stay hidden.
- **Opening.** `purse.open` `{ members, rules, change }`; the id of the purse is the id of the transaction. `members` — 1 to 256 one-time
  voting keys. `rules` — 1 to 16 rules `{ of, min, limit, per }`: at least `min` votes out of the keys `of`; `limit` — the hash
  of the most one operation may take, or `null`; `per` — `{ count, ms }`, at most `count` operations (up to 100) in `ms`, or `null`.
  `change` — whose votes change the terms: `{ of, min }` or an assembly `{ weights, bp }` (§Assembly). `min` is at most 32.
- **Notes.** The owner of a purse's note is `H(H(sk), purse; PURSE)`, where `sk` is the secret common to the members and `purse` is the id
  as a field element. Anyone can pay to such an address. The ordinary circuits derive the owner in another way, so they cannot spend these
  notes; whoever knows `sk` sees the notes but MUST NOT be able to spend them without votes.
- **The hidden limit** is `H(max, asset, salt; LIMIT)`. It binds the currency too.
- **Spending.** `shield.escrow.open`, `shield.escrow.deposit` (the circuit `purselock`) and `shield.transfer` (the circuit `pursepay`: up to two
  notes in, one note out, the change is the purse's again) carry `purse: { id, rule, limit, votes, seen, to? }`. The purse and `limit` are public
  inputs: `0` — the rule has no limit; `1` — the purse's own notes are merged and nothing leaves it; `2` — they move to the
  purse that replaces this one (§Assembly); otherwise the proof shows that the
  amount is not above the hidden limit. The network MUST refuse a `limit` other than the one of the rule, an operation above the pace of
  the rule, and an operation without enough votes. A merge (`rule: "merge"`) needs one vote of any member and does not count as spending.
  `pursepay` has one more public input, `to`: the owner for a move, `0` otherwise.
- **What stays with the members** — the change, and in a merge and a move the whole of the notes spent as one note — has `rho = H(sk, nf[0], nf[1]; RHO)` (tag 18), and the public input `seen` is its
  amount + `H(sk, nf[0], nf[1]; SEEN)` (tag 19) modulo the field (ADR 0132). A member's wallet MUST compute this note itself and not depend on the encrypted part.
- In the event `pool` such notes carry `seen`: `{ v, nf }` for a purse, `{ v, line, side, escrow, payout }` for a line of a deal, `{ v, line, tax }` for withheld tax (§Tax in deal).
- **A vote** is `{ by, sig }` — a signature of a voting key over `"accord/purse-vote/v1\n"` ‖ JCS({ chain, purse, n, act }); `n` is how many
  times the terms have changed, so votes given under former terms do not count. `act` is one of:
  - `{ act: "lock", escrow, terms, line_cm, line_index }` — on opening; `terms` is the hash of `{ plan, keys }`; for a deposit
    `role` instead of `terms`;
  - `{ act: "pay" | "merge", cm }` — the very note created. A payment by votes is accepted once: a repeated `cm` MUST be refused;
  - `{ act: "change", members, rules, change }`;
  - `{ act: "motion", terms, note, close_at }`, `{ act: "vote", motion, yes }` (§Assembly).
  A vote does not name the notes spent: if they were taken by another operation, the payment is proven again with the same votes.
- **In a deal** the payer of the lines is the purse, so everything that comes back is the purse's; any member claims it.
  A line of a purse is not moved to another deal (§Line move, §Hidden move, §Spending by power of attorney apply to the recipient's side
  only: an allowance paid from a purse works, and its remainder returns to the purse).
- **Change.** `purse.change` replaces members, rules and `change`, and increases `n`; `paid` and `spent` stay. `used` stays for the rules with
  the same `limit` hash, and among those without a limit for the ones that are byte for byte the same (JCS); it is cleared for the others: a right for once does not come back with a change elsewhere. The money stays where it is.
- **Event** `purse` `{ purse, change: opened | changed | spent, by, rule, escrow, cms }`. `spent` in the state counts operations that took
  money out: a member who knows of fewer sees that something has not been told.

## Assembly (ADR 0130)
All members of a purse decide by weight. `change: { weights, bp }`: `weights` — a non-negative integer up to 10^9 for every member in the order of
`members`, at least one above zero; `bp` — 0…9999. Such a purse is changed only by a motion: `purse.change` MUST be refused.
- **`purse.motion`** `{ purse, terms, move?, note, close_at, vote }`: `terms` — complete new `{ members, rules, change }`, or `null` for a decision in words; `note` — the hash of the text;
  `close_at` — after the current time; `vote` — of any member, counted as a "yes". The id of the motion is the id of the transaction. At most 32 open motions of one purse.
- **`purse.vote`** `{ motion, yes, vote }`: once per member; it cannot be taken back.
- **The outcome** is decided in the block of the vote: adopted — "yes" is more than `bp` / 10000 of all the weight (not of those who voted); rejected — it can no longer be reached.
  At `close_at` an undecided motion is rejected by a one-shot trigger.
- **Adopted terms are in force at once**, by the rules of §Joint purse "Change". Every other open motion of the purse becomes `void`: it was proposed and voted for under other terms.
- State `motions[id]` `{ purse, n, terms, note, by, opened_at, close_at, voted, yes, no, state: open | adopted | rejected | void }`; event `motion` `{ motion, purse, state, yes, no }`
  on every vote and at the end. Votes and weights are visible as those of one-time keys.
- **Replacement (ADR 0131).** Instead of terms (`terms: null`) a motion may carry `move: { purse, base }`: a purse already opened, with unchanged terms, nothing spent and at least one of the
  same voting keys; `base = H(sk)` of its members' secret. The act of the vote then has `move` too. On adoption the network checks the purse again (otherwise the motion is `void`), and in
  the same block the former purse gets `moved: { purse, to }` with `to = H(base, purse; PURSE)`; its `members` are only those who are in the new one, it has no rules, `n` increases, and `used` passes
  to the same rules of the new purse. After that the network MUST refuse every spending from it, change and motion except `rule: "move"`, `limit: 2`, `to` equal to `moved.to`, with one
  vote for `{ act: "move", cm }`. A move does not count as spending. Refunds of earlier deals still come to the former purse and move on the same way.

## Will (ADR 0133)
The money of a shielded wallet passes to its heirs. A will is `{ key, registry, terms, wait, seal, letters, keys, state }`; its id is a random non-zero field element, chosen by the owner because it is a part of
the address. It belongs to ordinary wallets; joint purses go by their own rules.
- **Terms.** `terms = H([owner₁, bp₁, …, owner₈, bp₈, salt], WILL)`: up to 8 heirs, empty places are zeros, the shares in basis points make up 10 000. `null` — the will is withdrawn. `wait` — the time to object, up to 366 days;
  a wallet SHOULD offer at least 30 days.
- **Letters.** Always 8, in an order that says nothing; an empty place holds a letter nobody can read. A letter is `{ will, nk, auth, view, heirs, salt, heir }` encrypted as a note for the heir's address, then with AES-256-GCM by a common key;
  `seal` — SHA-256 of that key, `keys` — the key encrypted for each of the 1–8 keepers, who are not named.
- **States.** `set` → `due` by `will.due` of the registry → `open` in the first block at or after `at` = the time of the record + `wait` (a one-shot deadline). `will.alive` and `will.change` return it to `set` from any state.
  The network MUST refuse `will.due` for a withdrawn will. `will.hand` is accepted once, for an open will, with a key that fits `seal`.
- **The circuit `inherit`**: public `root, nf[4], will, terms, heir, cm`. It proves that up to four notes of one currency are in the tree and belong to `H([nk, auth, will], ADDRESS)`, `will ≠ 0`; that `nf` are their nullifiers; that `terms` opens to shares
  that make up 10 000; and that `cm` is a note of the heir number `heir` with the sum of `⌊v·b/10000⌋ − ⌊v·a/10000⌋` over the notes, where `a` and `b` are the borders of the heir's share.
- **`will.take`**: the network MUST check that the will is `open`, `terms` is its own, the four nullifiers are different, and for each of them: either it is new, or it is in `will_note` without the bit of this heir. A nullifier spent by the owner has no
  `will_note` and is refused. New nullifiers are recorded as spent; the note is appended to the tree. An audit copy is made as for a transfer.
- **Events** `will` `{ will, state, at }`, `state` — `set`, `due`, `open`, `handed`, to everyone. A node gives the ids of open wills on connecting.
- **The first will moves the money**: a wallet MUST have the will on the network before it passes to the new address. After a key rotation the new address keeps the will, and new letters are put on the network.

## Tax in deal (ADR 0099)
Tax is withheld at the moment of payout, not from a report.
- **Rate.** `tax.rate { currency, rates: [{ kind, bp }], treasury: { did, owner, key, url? } }` — from an authority of a jurisdiction with `tax: true`
  (section 11 §Auditors) whose jurisdiction includes the currency; `rates` — 1 to 8 different kinds (ADR 0135), the first one is the ordinary; `kind` — `[a-z][a-z0-9_.-]{0,30}`,
  `bp` — 0…10000 basis points; `treasury` — the
  treasury's shielded address, its key for sealings and the address for requests (http or https, up to 256 characters, §Tax back). A new list for a currency replaces the previous one; the table has at most 8 currencies. The
  table is in the state root (`["tax"]`) and available by the `/tax` request.
- **Terms of tax** `{ parts: [{ kind, share }], salt }`: what a payout is for — 1 to 4 parts, `share` — an integer > 0 (for example, the price of the part), the sum up to 2⁵³ − 1.
  Their hash is `H([kind₁, share₁, …, kind₄, share₄, salt], TAXTERMS)`: a kind is the bytes of its name as a big-endian integer, empty places are zeros.
- **A taxable payout** has this hash in `payouts[i].tax`. The opening of its line carries the terms (`tax`). A recipient MUST NOT take an opening without the terms of the plan for a payment: the payout could not be claimed.
- **The claim.** The recipient MUST claim the line with the `claimtax` circuit: added to the public inputs of `claim` are `tax_cm` — the hash of the current rate table (Poseidon2, tag 15, over 8 rows
  `(currency, treasury owner, key_cm, (kind, bp) × 8)`, empty places are zeros), `tax_terms` — the hash from the plan, `cm_tax` — the tax note, `tax_ct` and `tax_seen` (below). The payout is cut into the parts by the borders `⌊payout × (share₁ + … + shareᵢ) / Σ share⌋`,
  so that together they are exactly the payout; the tax is the sum of `⌊part × bp / 10000⌋` at the rate of the part's kind. A kind that is not in the row is taxed at the first rate; a currency that is not in the table is not taxed.
  The recipient gets the payout less the tax, the treasury the tax as a separate note. A refund (mode 1) is not taxed and does not need the terms. The transaction carries two encrypted notes and `sealed` — the third note sealed for the treasury;
  the audit copy includes the tax and the terms.
- **The treasury's key** (ADR 0134): base64url of an ML-KEM-1024 encapsulation key (1568 bytes, FIPS 203) ‖ a point `P` of Grumpkin (x, y — 32 bytes each, big-endian). The network MUST refuse a key with a coefficient
  not below q = 3329, a point off the curve or zero. `key_cm = H([k₀…k₂₄₃, P.x, P.y], TAXKEY)`, where `k` are the coefficients of t₀…t₃ and then of M₀₀, M₀₁, …, M₃₃ (`M_ij` = Â[j][i] after the inverse transform), 12 bits each, 21 in an element, the first one the lowest.
- **The sealing** is the encryption K-PKE of FIPS 203 without `Compress`, modulo (x²⁵⁶ + 1, q): `u_i = Σ_j M_ij·r_j + e_i`, `v = Σ_j t_j·r_j + e₄ + 1665·m`, the coefficients of `r` and `e` are −2…2, `m` — 256 random bits; and
  `E = d·G`, `S = d·P`, `d` — a random number, 0 < d < 2²⁵³. `sealed` — base64url of u₀…u₃, v (12 bits per coefficient, `ByteEncode₁₂`) ‖ E. `tax_ct = H([c₀…c₆₀, E.x, E.y], TAXCT)` with the coefficients packed as above.
  `k = H([m_lo, m_hi, S.x, S.y, line_cm, tax_ct], TAXSEAL)`, the two halves of `m` 128 bits each, the lowest bit first; the note's `rho = H([k, 1], TAXNOTE)`, `tax_seen` = tax + `H([k, 2], TAXNOTE)` modulo the field.
  All of this is proven by the circuit. Any other sealing has no proof, so the treasury can always read and spend its note.
- A currency without a rate is sealed for the first row of the table, with a zero. While the table is empty the key is arbitrary.
- The network MUST compute `tax_ct` from `sealed` itself and refuse bytes that are not a sealing (length, a coefficient not below q, a point off the curve). In the event `pool` the tax note has no encrypted part and carries `seen: { v: tax_seen, line, tax: sealed }`.
- **The treasury's wallet** MUST try every such note, and after being away — all it has missed; the note is its own if the commitment matches for one of its currencies.
- The network MUST reject a claim of a taxable line with a different `tax_cm` (not the current table), with `tax_terms` other than in the plan, and a claim of a
  non-taxable one with tax fields. If the rate changed before the claim, the recipient fetches the table again (by a
  one-time request, not by polling).
- The network does not check that a kind fits what is sold: that is a matter for the tax authority and a warrant.
- Who declares a payout taxable is decided by the sphere profile and the law of the jurisdiction; the network only guarantees
  that what was declared is withheld. The tax authority sees turnover not declared taxable in the turnover report
  (section 11) and by warrant.

### Tax back (ADR 0136)
The money for a purchase has gone back by another deal: the treasury returns the tax withheld from it. The network keeps in a claimed line of a taxable payout `tax_cm` — the hash of the table the tax was withheld by.
- **The buyer's signature.** Before the money of the return is locked, the payer of the purchase signs with their key in it `"accord/tax-return/v1\n" ‖ JCS({ chain, purchase: { escrow, payout }, key, to, parts })`: `payout` — the number of the taxed payout in the plan,
  `key` — the key of the recipient in the return deal, `to` — the owner of the address the money goes to, `parts` — `[{ kind, share }]`, what the returned sum consists of.
- **The request** `tax.back { sealed }` to `treasury.url`, signed with the seller's key in the purchase. Sealed for the treasury: `{ purchase: { escrow, line, amount, currency, terms, table }, back, parts, sig, pay_to }` — the line's number, the amount before the tax, the terms of tax and the
  table as it was; `back` — the opening of the line of the return deal. The `did` in addresses SHOULD be the key of the request: the treasury does not need the names.
- **The treasury MUST check** by the proven state of the network: the line of the purchase is claimed as a payout and is taxable; the request is signed by the key of its recipient; the tax note for this line has come to its wallet; the table and the terms match their hashes and give exactly this tax;
  the line of the return deal fits its opening, is claimed as a payout and went in full; `parts` add up to its sum; the signature is that of the payer's key in the purchase.
- **How much.** The treasury MUST count what has been returned of each kind for a line of a purchase. No more of a kind can be returned than was paid for it. The tax for the returned sum is `⌊sum × bp / 10000⌋` at the rate of the purchase, for a kind returned in full — all that was withheld for it; the refund is the difference
  between after and before.
- **Once.** One line of a return deal gives one refund. It MUST be recorded with its note before it is paid; a repeated request gets the same answer `{ refunded, cm }`.
- The seller SHOULD ask when the return deal is over. If the treasury cannot be reached, the seller repeats the request with growing pauses; a refusal (`forbidden`, `bad_request`) is final.

## Secret ballot (ADR 0100)
Every person who is on the network's roll of people (§Roll of people) when the ballot is opened can vote: one person — one
vote, and nobody sees who voted how, including the network and the organizer.
- `vote.open { ballot, title, options, close_at }` — the organizer (with their own key, under the passport limit): 2…20
  different options, a deadline after the current time. Votes are visible at once (`/ballot?id=`), the result is final at the
  deadline.
- `vote.cast { ballot, choice, proof, inputs: { root, scope, nf, msg } }` is signed by a one-time key; the right to vote is a
  person tag by the `person` circuit (section 07 §Person's vote): `scope` = 2^42 + 40 bits of
  SHA-256(`"accord/vote/v1\n"` ‖ id), `msg` = the field of SHA-256(`"accord/vote/v1\n"` ‖ id ‖ `"\n"` ‖ choice) — a vote
  cannot be switched to another option; `root` is the root of the roll as it was at `vote.open` (`roll: { root, size, n }` of the ballot). The network MUST reject a repeated tag `nf` in the
  same ballot and a vote after the deadline. The key's limit is not spent on a vote: the tag limits it.
- At the deadline (a one-shot trigger) the ballot closes: the `ballot` event with the result (`state: "closed"`) goes to all subscribers.
- **Hidden votes** (ADR 0161): `hidden: { reveal_ms }` in `vote.open`, up to 30 days.
  - `vote.cast` has `commit` instead of `choice`: the field of SHA-256(`"accord/vote-commit/v1\n"` ‖ id ‖ `"\n"` ‖ choice ‖ `"\n"` ‖ salt), where the salt is a random field element;
    `msg` = the field of SHA-256(`"accord/vote-hidden/v1\n"` ‖ id ‖ `"\n"` ‖ commit). An open choice in such a ballot MUST be rejected, and the other way round.
  - After `close_at` no more votes are taken and the `ballot` event with `state: "reveal"` goes to all; `reveal_until` is the time of that block + `reveal_ms`.
  - `vote.reveal { ballot, nf, choice, salt }` is taken only then, once per vote and only if it fits the commitment. Any key may sign it and no limit is spent. The voter's wallet MUST write the opening down before it sends the
    vote and SHOULD reveal at the event, from a new one-time key, also after a restart.
  - The ballot closes when all votes are revealed or at `reveal_until`. `unrevealed` in the event is how many votes are not counted.
- **A ballot for a circle** (ADR 0162): `voters` in `vote.open` — from 3 to 5000 different leaves of the network's roll of people. The network MUST reject a leaf that is not on it now. It makes a tree of the same depth over them in
  the given order; `root` of a vote MUST be the root of this tree, everything else is as usual.
  - The organizer finds the leaf of a person by their passport: `person` in `["enrolled", "<verifier>#<passport id>"]`, then `["person", anchor]` — its `key` MUST be this passport — and `["voter", index]`. It MUST check the passports shown to it (section 09) and SHOULD sort the leaves.
  - The list is visible to everyone while the ballot is open (`["circle", id]`), its root and size remain. Who has voted is not visible.
- **A vote given to somebody else** (ADR 0166). The receiver makes a one-time key; the owner makes the tag with `msg` = the field of SHA-256(`"accord/vote-proxy/v1\n"` ‖ id ‖ `"\n"` ‖ the did of the key) and hands over `{ v: 0, ballot, to, proof, inputs }`.
  `vote.cast` with `proxy: true` MUST be signed by this key and may have any choice (or `commit`).
  - The owner's own vote with the same `nf` takes the place of such a vote until the deadline: the network keeps in `proxied` what was cast. Any other repeated tag MUST be rejected.
  - The receiver SHOULD use a new key for every vote given to it, otherwise the network sees that they were cast by one.
- **A ballot of securities** (ADR 0166): `asset` in `vote.open` (not together with `voters`): one unit — one vote, `tally` is in units.
  - The holder locks the units in a shielded escrow with the single role `holder` and exactly the plan `{ payer: "holder", payouts: [{ to: "holder", release: { time: { at: close_at } } }], refund_all: { time: { at: close_at } } }`, `close_at` — of the ballot,
    with the hidden condition `cond = H(min, asset, salt)` (§Shielded escrow). After `close_at` the units return.
  - `vote.cast { ballot, choice | commit, deal, min, salt }` is signed by the key of `holder`. The network MUST check that the deal is locked, its plan is exactly this one and its condition opens with `min`, the asset of the ballot and `salt`. The vote weighs `min`. The tag is `escrowField(deal)`: one deal votes once.
  - To give such a vote: `{ v: 0, ballot, to, deal, min, salt, sig }`, `sig` — by the key of `holder` over `"accord/vote-proxy/v1\n"` ‖ id ‖ `"\n"` ‖ to; it goes into `vote.cast` as `proxy`. The holder's own vote takes its place in the same way.
- Deferred: a circle larger than 5000.

## Common facts (ADR 0112)
One event may matter to many deals while the one who knows it is a party to none of them. Such a participant posts it on
the network once, and the plans refer to it with the `posted` condition (section 05).

- `fact.post { topic, values }` is signed with the participant's own key; the limit is by passport. `topic` is an id of the form
  `sha256:…`; participants' nodes compute it as `hashId({ posted: about })`, where `about` is defined by the profile. `values` —
  up to 8 whole numbers ≥ 0, the names `[a-z][a-z0-9_]{0,31}`.
- The network MUST reject a second fact with the same sender and topic (`conflict`): facts are neither corrected nor deleted.
- In the same block the network checks the conditions of every open escrow whose plan refers to this fact; before that, a
  shielded deal gets the `posted { by, topic, values }` event. All subscribers get the network event `posted`.
- A plan MAY refer to a fact that has not been posted yet: until then the condition is false. `ms` is a deadline known in
  advance from the moment of posting: a one-shot trigger, as for the other deadlines of a plan.
- The network does not judge the content. The parties choose whom to believe: the did in the plan is part of the agreement.
- Everybody sees the facts and that some deal refers to a topic. A profile MUST NOT put personal data into `about` or `values`.

## Groups (ADR 0088)
A threshold group ties many shielded deals to a common outcome, "has it filled": each deal is separate, and the network
sees neither the participants nor the amounts, but it sees how many deals have been admitted to the group.

- `group.open { group, min, max, decide_at }` is signed by the organizer with their own key (the limit is by passport).
  `group` is an id of the form `sha256:…`; participants' nodes compute it as `hashId({ group: ref, owner })`. The network
  MUST check: there is no such group yet, `1 ≤ min ≤ max ≤ 1000`, `decide_at` is later than the network time.
- The network MUST reject a `shield.escrow.open` with a plan whose conditions refer to a group (`group`, spec 05) if the plan
  refers to more than one group, or the group does not exist or is already decided.
- `group.join { group, escrow }` is signed only by the group's organizer, after checking the payment themselves
  (they see the amount and currency in the line's opening, the network does not). The network MUST check: the deal's plan
  refers to this group; the group is not decided; the deal is locked and nothing has been refunded; the deal is not in the
  group yet; the deals counted are fewer than `max`. The transaction is paid for from this deal's transaction allowance. The
  parties to the deal get the `joined { group, count }` event.
- **Counted** is an admitted deal on which nothing has been refunded. Backing out before the decision frees the place.
- **Decision.** In the first block with a time not earlier than `decide_at`, before checking the escrow conditions, the
  network counts the deals: at least `min` — `reached`, otherwise `failed`; the outcome and the count are fixed, and each
  admitted deal gets the `group { group, outcome, count }` event. The `group` condition of a deal that was not admitted is
  `failed` after the decision.
- **A group by amount** (ADR 0089): `group.open` with `target` (an amount ≥ 1) and `currency`; `max` is up to 10000. The
  payer locks the deal with a hidden condition `cond = H(min, asset, salt)` (§Shielded escrow, the `lock` circuit); the
  network stores it with the deal. Only a deal with such a condition is admitted to a group by amount.
- `group.sum { group, batch, members, proof, inputs: { cond[32], asset, floor } }` is signed by the organizer (the
  `groupsum` circuit) — a proof for a batch: the hidden conditions of the deals `members` (1–32, all different) are in the
  group's currency, and the sum of their `min` is not below the batch threshold `floor`. The network MUST check: the group is
  by amount and not decided; `batch` is 0…999; each deal is in the group and counted; `cond[i]` is the lock condition of
  `members[i]`, the others are zero; `asset = assetField(currency)`; `1 ≤ floor ≤ target`; the proof verifies. A batch proof
  replaces the previous one with the same `batch` and removes batches that share deals with it. The network sees only the
  batch thresholds — neither the amounts of the contributions nor the amounts of the batches.
- The decision of a group by amount: `reached` if the deals counted are no fewer than the group's `min` and the sum of the
  thresholds of the batches whose deals are all still counted is not below `target`. A refund of a deal before the decision
  invalidates its batch, and the organizer proves it again.
- The `decide_at` of undecided groups and the `time.at` of conditions are deadlines for the node's one-shot trigger (like
  `deadline`), not polling.

## Anonymous sender
A per-passport limit without the sender's name (following the RLN scheme).
- `passport.enroll` — once per passport (`conflict`): a leaf `H([secret_hash, quota], MEMBER)` is added to the list,
  where `quota` is the passport's limit per minute. The secret: `fieldOf(SHA-256(seed ‖ "accord/member/v0"))`.
- An anonymous transaction is signed with a new one-time key and carries `body.rl = { proof, inputs: { root, epoch, nf, msg } }`
  (the `ratelimit` circuit): the leaf is in the list with the root `root`; `nf = H([secret, epoch, k], RATE)`, `k < quota`;
  `msg = fieldOf(JCS({ chain, from, type, at, body without rl }))` — the proof is bound to this transaction.
- `epoch` is a minute of the network (`⌊T / 60 000⌋`), the current or the previous one; the root is a valid one; a repeat of
  `nf` in a minute is `rate_limited`. An anonymous transaction does not spend the ordinary limit.
- **Valid roots** are the current one and those that were current in this minute or the previous one (each has the minute when
  it was last current). The network forgets older ones at the beginning of a block: a proof older than the previous minute
  would not pass anyway, and the set of roots does not grow with the number of participants.
- **The list is a Merkle tree of depth 48 with stored nodes.** Adding and zeroing a leaf recompute one branch
  (48 hashes), not all the leaves; a wallet builds the path of its leaf the same way. Nodes are immutable: a draft block that
  was not accepted does not harm the parent's tree. The root is the same as by definition (over all the leaves).
- Revocation or expiry of a passport zeroes the leaf; only the new root remains valid, and old proofs
  do not pass.
- The result of an anonymous transaction and of transactions of shielded deals is sent to all subscribers: the sender is not
  named.


## Roll of people (ADR 0163)
One person — one entry, however many passports they have. Votes, reviews and the free share of search are counted by it, limits of operations by passports.
- `passport.enroll` of a passport of kind `person` that discloses `anchor_network` (section 09 §Reputation anchor, the sphere `network`) puts the person on the roll: a leaf `H([secret_hash, 0], MEMBER)` at the end of
  a tree of depth 48. The issuer of the passport MUST have the role `people`; otherwise only the list of passports changes. A wallet SHOULD disclose nothing but `ops` and `anchor_network`.
- **One entry for an anchor.** If the anchor is already there, the former passport leaves both lists in the same transaction.
- **The secret.** With the same `secret_hash` the person stays the same. Another one counts from the later of now and 30 days after the time since which the former one counted; until then the person is not on the roll.
- **Leaving.** The entry is zeroed with its passport (revocation, expiry, the verifier no longer accredited or without the role `people`) and is never used again: a person who comes back is at the end of the roll.
- `n` grows with every change. While a ballot for everybody is open, the network MUST keep the leaves that have left since it was opened (`["voter_gone", index]`: the leaf and `n` of the change), so that anybody can put its roll together:
  the first `size` leaves with those that left at a greater `n` than that of the ballot. `/roll` gives the roll now, `/roll?ballot=` — of an open ballot. A wallet MUST check its root against the proven one and MUST read it as a whole.
- **The role `people`** SHOULD be given only to verifiers that get `anchor_network` from one accreditor, the same for the whole network: anchors of different accreditors do not match.

## Person tag (the `person` circuit, ADR 0060)
One person — one tag in a scope (for example, reviews of a given participant, section 07 §Person's vote).
- The leaf `H([H([secret], SECRET), quota], MEMBER)` in the tree with the root `root`; on the roll of people `quota` = 0.
- The public values are `{ root, scope, nf, msg }`: `nf = H([secret, scope], PERSON)` (purpose tag 10, its own, so it will not
  coincide with the transactions' nullifiers); `msg` is the hash of what the tag is attached to. There is no number `k`: a
  person cannot get a second tag in the same scope.
- Tags in different scopes cannot be linked to each other or to a person.

## Review tickets (ADR 0064)
A party to a closed deal adds a ticket with which it later writes a hidden review (section 07 §Hidden review).
- `review.ticket` is signed with the key of the role `role` in the shielded escrow `escrow`. The network MUST check: the
  escrow is closed; `subject_role` is another role of this deal; `link` is a deal key link `{ issuer, deal_key, sig }`
  (section 04), where `issuer` = `subject` and `deal_key` is the key of the role `subject_role`; `secret_hash` is a field
  element. One role — one ticket per deal (`conflict`). The transaction is paid for from the deal's allowance, and the result
  goes to everyone, as with shielded escrow transactions.
- A leaf `H([secret_hash, 0], MEMBER)` is added to the tree of the participant `subject` (depth 48, the hash as in the
  anonymous limit list); the new root is remembered forever: the tree only grows, and every former root contained only real
  tickets.
- `GET /tickets?subject=` → `{ size, root, leaves }` — the leaves of the participant's tree, for the proof.
- What everyone sees: that a certain deal of the participant has closed and one of its parties has added a ticket (the role
  key is one-time).

## Audit copies
If genesis has auditors, every `shield.*` and `shield.escrow.open/deposit/claim` transaction (except `shield.escrow.fact`: a
fact does not move money) MUST carry `body.audit` — copies by jurisdiction, sealed with shares for their auditors, and
`body.audit_tag` — tags (section 11). The network checks the structure of the copy and stores it with the transaction's open
commitments (`cm`), so that the auditors, having opened the copy, can check it against the transaction.

## Random number
Every block carries a number that its contents do not affect (ADR 0121). It is mixed from secrets the validators committed to in advance.
- **A commitment** to a secret (32 bytes, base64url) is `"sha256:"` + hex SHA-256(`"accord/turn-commit/v0\n"` ‖ the 32 bytes). The state keeps
  one for each validator that has proposed a block: `["turn", did]`.
- **A block** holds `reveal` — the secret its proposer committed to, `null` if there is no commitment yet — and `next`, the commitment to the
  proposer's next secret. A block whose `reveal` does not match the commitment is not valid.
- **The number** is `random` = `"sha256:"` + hex SHA-256(`"accord/random/v0\n"` ‖ JCS({ prev, height, reveal })), where `prev` is the number of the
  previous block; before the first block it is the same hash of JCS({ chain }).
- A secret MUST be unpredictable and MUST NOT be shown before its block. It SHOULD be derived from the validator's key set and the count of its turns:
  HMAC-SHA-256 with the key SHA-256(`"accord/turn-secret/v0\n"` ‖ the set's secret) over `chain ‖ "\n" ‖ n`. A restarted validator then opens the right
  one; after a key rotation the secret of the former set is still opened.
- **Who knows it when.** The proposer of a block learns the number just before the others. So whatever depends on a number MUST be settled in a block
  before the one that brings it.
- Limits: a proposer MAY stay silent and lose its turn; the number then comes from the next validator, and the lost turn is visible (the round in the
  decision). Validators whose turns follow one another and who act together know the numbers of their own blocks beforehand.

## Beacon
A source of randomness for "due date" checks (section 13 §Proof of storage): **the beacon of time T** is the `random` of the first
decided block with a time not earlier than T. Before T nobody knows it, after T it is the same for everyone.
- `GET /beacon?at=T` → `{ prev, block, commit }`: the block, its decision and the previous block; `wait=1` — wait for such a
  block (the response comes at the moment of the decision, not by polling). If there is no block yet — 404.
- Check: the decision is signed by a quorum of validators and refers to the block; `block.time` ≥ T; `block.prev` is the id of
  `prev`, and `prev.time` < T (the block is the first after the time).
- Limits: blocks are made when there are transactions; the beacon of a time appears with the first block after it. The rest is
  as for the random number.

## Node and participants
- `POST /tx` — accept a transaction into the queue (and send it to the other nodes).
- `/watch` (WebSocket) — a participant's subscription: the node sends `{ t: "challenge", c }` (random 32 bytes), the participant answers `{ chain, did, c, since?, have?, sig }`, signed over
  `"accord/watch/v1\n"` ‖ JCS({ chain, did, c }): a signature seen elsewhere opens nothing. The response is `{ t: "snapshot", height,
  time, account, pool, members, keys, pescrows }`, then `{ t: "events", height, time, events, account? }` for each
  block — only the events that concern the participant, and the common ones (pool notes, the list of participants, shielded
  deals, results of anonymous transactions). `since` — resend the events of missed blocks (a node MAY remember only the last ones). `have: { outputs, nullifiers }` — how many the participant
  has already: `pool` in the snapshot then holds only what comes after them, whole, however long ago that was; without `have` — everything. The participant learns the result of
  its transaction here too, not by polling. `POST /tx` answers `202 { ok: true, id }` when the transaction is in the queue (`id` — hashId of the whole transaction) or
  `400 { ok: false, error }`; `error` begins with the refusal code where there is one.
- `GET /pool?outputs=N&nullifiers=M` → `{ outputs, nullifiers }` — the next page of the history from these numbers on (v0: up to 500 outputs and 1000 nullifiers), two empty lists — the end. Outputs come without the encrypted
  note: `{ index, cm, seen? }`. With `notes=1` — `{ index, cm, note, seen? }` and no nullifiers.
- **A wallet reads the history once** (ADR 0179). It SHOULD keep between starts the places of the tree, the nullifiers, its own notes and the number up to which it has tried to open the encrypted ones, and ask only for the
  rest. It MUST ask for encrypted notes in a row, not one by one: a request for a single note tells the node whose it is. If the last place it keeps is not the same at the node, what it keeps is not the history of this network:
  it starts from nothing. All of this can be restored from the keys.
- **Events** (`events` of a block), the main ones: `{ kind: "tx", id, from, type, ok, error }` — the result of one's own transaction; `{ kind: "pool", outputs: [{ index, cm, note }],
  nullifiers }` — new notes, everyone tries to open them; `{ kind: "pescrow", id, change }` — a shielded deal. `change.kind`: `opened` (`plan`, `keys`, `funded_at`, `lines`), `deposit`
  (`role`, `min`, `lines`), `fact` (`fact`, `openings`), `released` and `refundable` (lines to be claimed), `claimed` (`index`, `cm`, `pay`), `closed` (`closure`). A participant
  MUST ignore the kinds it does not know.
- A participant that acts only by the role keys of shielded deals (a shop that sells) does not need a bound passport.
- Read-only: `/proof?key=` (a state leaf with a proof, §State root), `/tickets?subject=` (review tickets), `/status` (height, validators), `/closure?id=` (the closure certificate), `/closed?ids=` (outcomes of closed deals in batches of up to 100, for a party that was switched off when the deal closed: once at startup, not polling), `/hidden?cm=` (hidden move leaves by line hashes), `/uses?tags=` (document
  uses), `/holding?issuer=&tag=` (the holder of a transferable document), `/revocations?tags=` (document revocations: tag → who → when),
  `/audit` (auditors and copies).
- `/genesis` — the genesis: anyone checks it against the network's name.
- A participant MUST NOT act on the word of one node: what a node says about its deal is checked with a proof (§State root,
  "Light client") before releasing, claiming or handing anything over.
- `/p2p` (WebSocket) — between nodes: each side sends `challenge { c }` and is answered `hello { did, height, c, sig }`, signed over
  `"accord/p2p-hello/v1\n"` ‖ JCS({ chain, did, c }); a node that has not introduced itself is not listened to. Validators and the
  nodes from the settings take part, the others are guests: they get decided blocks but have no say, and their number is limited. Then `tx`, `proposal`, `vote`, `decided { block, commit }`,
  `get_blocks { from }` → `blocks { items: [{ block, commit }] }`, `closure_sig`. A node that has fallen behind catches up
  from its neighbors' blocks and checks every decision (the quorum's signatures). There are no timer-based reconnections.
- **Restarting a node.** A node stores, next to a block, the result of checking the proofs of its transactions, and on recovery
  executes the blocks with that result rather than treating all proofs as valid: otherwise a transaction with an invalid proof
  would change the state, and the root would not match.

## Light wallet (ADR 0180)
A wallet that does not follow the whole network. It MUST NOT ask a node about one note, one line or one deal of its own: everything is asked for in portions that hold many others. A full wallet needs nothing of this section except telling.

- **Slip.** Whoever makes a note for somebody else SHOULD tell its owner: `{ v: 0, owner, value, currency, rho, cm, index }` — what §Notes hashes, the result and the place in the tree. It is sent only sealed (section 4):
  `accord.paid { sealed }` → `{ ok: true }` to a person; `sealed` in `issuer.funded`; `{ t: "note", slip }` in `purse.message` to the members of a purse. A message that did not get through SHOULD be repeated until the recipient answers. The
  recipient MUST recompute `cm`, MUST check that `owner` is theirs and that the leaf `index` of the tree is `cm`, and only then count the money. Lines of deals need no slip: their openings are in the events.
- **Chunks.** The leaves of a tree are divided into chunks of 2¹⁶, a chunk into blocks of 2⁸. `of` — `notes`, `members` (the list of passports) or `people` (the roll; `ballot=<id>` — as it was when the ballot was opened).
  - `GET /tree?of=&chunks=c1,c2` (up to 16) → `{ size, root, chunks: { c: { mid, up } } }`: `mid` — the nodes of level 8 inside the chunk, without the empty ones at the end; `up` — the siblings on the way from the chunk to the root.
  - `GET /tree/leaves?of=&chunk=&from=` → the leaves of the chunk from this one on, 32 bytes each, most significant first.
  - The wallet takes the leaves of the whole chunk, finds its own, computes the block and the rest of the path up to `root`, and MUST check `root` by a proof of the leaf `["pool_root", root]`, `["members"]`, `["people"]` or `["ballot", id]`. What lies inside a
    full chunk of `notes` does not change: it SHOULD be kept.
- **Groups.** The group of an id is the first `bits` bits of SHA-256 of it as text. Ids are those of deals, joint purses and one's own transactions, and for a hidden move the hash of the line. `bits` = max(0, ⌊log₂(notes / 2¹⁶)⌋ − 6), at most 24.
  - In `/watch` the answer to the challenge has `light: { bits, groups, after }` (`after` — the height up to which the wallet has heard). The node then sends events of deals, purses and results only for these groups, new notes without the encrypted part
    and only those made by them, and no changes of the list of passports. `{ t: "follow", n, groups }` replaces the set of groups; the answer is `{ t: "following", n, height, pescrows }` — the deals of the new groups as they are now.
  - `first` in the snapshot is the earliest block whose events the node remembers. If the participant has heard less, full or light, it MUST take the state of its deals anew.
  - `GET /groups?bits=&groups=&from=` → `{ batches: [{ outputs, nullifiers }], next }` — what these groups have put into the tree since the place `from`; `hidden=1` — leaves of hidden moves.
- **Proofs.** `/proof` with several `key` (up to 16) → the other proofs in `more`. Asking about its deal, a wallet SHOULD add seven others from the same groups, always the same ones for this deal.
- **Sending.** A wallet MAY send a transaction through another node than the one it listens to: the node that receives it first could otherwise join it with the did of the subscription.
- **Spent elsewhere.** A wallet knows its spendings from the results of its own transactions. If a nullifier turns out to be used already, it checks the leaf `["nullifier", nf]` and drops the note.
- **Copy.** A wallet SHOULD keep an encrypted copy in a storage (section 13) after every change, and release the previous one only when the new one is confirmed. The format of a copy is the wallet's own business: nobody else reads it. The key MUST
  come from the owner's keys, and the keys MUST NOT be in the copy. Without a copy the money is restored by a full reading, but the one-time keys of unfinished deals and of joint purses are not (§Node and participants).

## State root (v1, ADR 0031)
`state` in a block is the **state root**: the root of a sparse Merkle tree over the state leaves. It does not depend on
how an implementation stores data, and it makes it possible to prove a single leaf without showing the rest.

**A leaf** is `{ k, v }`: the key `k` is an array of strings and integers, the value `v` is JSON (integers only).
- The leaf's path is the 256 bits of SHA-256(JCS(k)), starting from the most significant bit of the first byte.
- The leaf hash is SHA-256(`"accord/state-leaf/v1\n"` ‖ JCS({ k, v })).
- The node hash is SHA-256(`"accord/state-node/v1\n"` ‖ left ‖ right); if both children are empty, it is empty.
- An empty subtree is 32 zero bytes. **A subtree with one leaf is the hash of the leaf itself** (a compressed tree); a node
  splits on the next bit of the path only if there is more than one leaf in the subtree.
- The root in a block is `"sha256:"` and the hexadecimal hash of the root.
- **Storing the tree** is up to the implementation; the root does not change because of it. A node SHOULD store the tree nodes
  and after a block recompute only the leaves the block touched and the path from them to the root, not all the leaves. Tree
  nodes are immutable: a draft block that was not accepted does not spoil the parent's tree.

**State leaves:**
| Key | Value |
|---|---|
| `["config"]` | `{ chain, ledger, params, audit }` — from genesis |
| `["council"]` | `{ accreditors, k, wait_ms }` — §Council |
| `["decision", id]` | `{ type, body, votes, opened_at, until, at }` — an open decision of the council; `at` — when it is in force, `null` — it is gathering votes |
| `["head"]` | `{ height, time, validators }` after the block (the block id is not part of the root) |
| `["random"]` | the random number after the block (§Random number) |
| `["turn", did]` | `{ n, commit }` — how many secrets a validator has opened and its commitment to the next one |
| `["accreditation", did]` | `{ roles, until, by }`, `by` — the accreditors whose votes decided it, sorted; `null` — from genesis |
| `["passport", did]` | `{ key, issuer, kind, limit, expires }` — the bound passport |
| `["revoked", issuer#id]` | `true` |
| `["bucket", limit key]` | `{ milli, at }` — the transaction allowance |
| `["seen", transaction id]` | until what time to remember it |
| `["balance", did, currency]` | the balance; a zero balance has no leaf |
| `["issuer", currency, did]` | `{ position, issued, redeemed }` |
| `["reserve", currency, did]` | `{ amount, until, by, at }` |
| `["redemption", id]` | `{ holder, claim, issuer, currency, amount, at, paid_at }` |
| `["escrow", id]` | open escrow: agreement, plan, payer, lock, facts, payouts, deposits, outcome, certificate |
| `["stake", id]` | `{ id, party, beneficiary, amount, currency, purpose, at, state, terms?, leaving?, accused?, taken?, last?, promised? }`: `promised: { root, total, at }` — §Reserve behind promises, `leaving` — when it returns, `accused` — the open accusation with the votes, `taken` — how much has been taken in all, `last: { id, outcome, at }` — how the last accusation ended |
| `["equivocation", "validator:height:round:step"]` | `{ validator, height, round, kind, at, by, slashed }` |
| `["pescrow", id]` | shielded escrow: plan without amounts, role keys, facts, lines, deposits, outcomes, certificate, transaction allowance; `drawing: true` — a draw is due in the next block, `drawn` — the key it fell on; `standing: { at, until, by? }` — a ruling waits; `appeal: { key, ruling, outcome }` |
| `["audit_copy", transaction id]` | the audit copy (section 11) |
| `["member", number]` | a leaf of the anonymous limit list |
| `["members"]` | `{ root, roots }` — the valid roots of the list, sorted as hex strings |
| `["enrolled", issuer#id]` | `{ index, expires, person? }`, `person` — the anchor |
| `["people"]` | the roll of people `{ root, roots, size, n }`; while nobody has been on it there is no leaf |
| `["person", anchor]` | `{ key, hash, since, index }`: the passport (null — no longer valid), the hash of the secret, since when it counts, the leaf (null — not on the roll) |
| `["voter", number]` | a leaf of the roll of people |
| `["voter_gone", number]` | `{ leaf, n }` — a leaf that has left the roll while a ballot for everybody is open |
| `["rate", minute, tag]` | `true` |
| `["use", tag]` | `{ at, by }` — a document use |
| `["holding", issuing party#tag]` | `{ holder, hops, max, issuer, at }` |
| `["doc_revoked", tag, who]` | the time a document was revoked (by the network's clock) |
| `["pool"]` | `{ size, frontier, root, supply }` — the note tree |
| `["ballot", id]` | a ballot: `{ organizer, title, options, opened_at, close_at, tally, nfs, closed, hidden?: { reveal_ms, reveal_until, sealed, left }, circle?: { root, size }, roll?: { root, size, n }, asset?, weights?, proxied? }` |
| `["circle", id]` | the leaves of the voters of an open ballot for a circle |
| `["tax"]` | the rates of tax in a deal `[{ currency, rates, owner, key_cm, key, treasury, by, at }]`; while there are no rates there is no leaf |
| `["pool_root", root]` | `true` — a root the note tree has had |
| `["nullifier", nullifier]` | `true` |
| `["ticket_tree", participant]` | `{ size, root }` — the review ticket tree (§Review tickets) |
| `["ticket", participant, number]` | a leaf of the ticket tree |
| `["ticket_root", participant, root]` | the time when the root became current |
| `["ticketed", "deal role"]` | the time of the ticket |
| `["succession", id]` | a decision on an issuer's successor (ADR 0068) |
| `["key_rotation", did]` | `[{ id, time, leaked }]` — the key rotations of a participant in order (§Key rotation) |
| `["hidden_line", line]` | a hidden move: the leaf number in the note tree, deadline, destination (`commit`) — for a payer who missed the event (§Hidden move) |
| `["group", id]` | a threshold group: organizer, `min`, `max`, `decide_at`, admitted deals, outcome (§Groups, ADR 0088) |
| `["posted", did, topic]` | a common fact: `{ values, at }` (§Common facts, ADR 0112) |
| `["motion", id]` | a motion of an assembly (§Assembly, ADR 0130) |
| `["will", id]` | a will: `{ key, registry, terms, wait, seal, letters, keys, state, at, handed }` (§Will, ADR 0133) |
| `["will_note", nullifier]` | which heirs have taken their share of a note, as bits |
| `["purse", id]` | a joint purse: `{ members, rules, change, n, used, paid, spent, moved? }` (§Joint purse, ADR 0127) |

The exact set of fields in each value is as in the descriptions of the transactions above; an implementation that adds something
new to the state MUST create a leaf for it (otherwise the root will not reflect the change). An implementation SHOULD
recompute the root from the changed leaves, not from scratch.

**A proof** of a leaf is `{ key, value | null, siblings, other? }`: the sibling hashes from top to bottom, down to the place
where the leaf is alone in its subtree. Absence is proven by an empty subtree on the path or by another leaf (`other`) whose
path matches ours over the whole length of `siblings`. To check: assemble the hash from the bottom up by the bits of the path
and compare it with the root from the block.

**Light client.** A person's phone does not store the state: a node serves `/proof?key=<key JSON>` →
`{ block, commit, proof, head }`, where `block` is the block header (§Block) and `head` is a proof of the leaf `["head"]`. The client MUST check that the decision is signed by a
quorum of validators known to it, that it is about this block, and that the proof matches `block.state`. In this way a
balance, a document use or the outcome of a deal is checked without trusting the node.
- The first list of validators is from the genesis, checked against the network's name; the next ones are from the proven `head`. A client
  SHOULD keep the last list and height between runs; if most of the validators have changed since the genesis, a client that starts
  anew MUST get a later list from someone it trusts (its settings, several participants), not from the node alone.
- The client MUST remember the greatest height it has seen and refuse an answer from an earlier one: a node could otherwise show
  the state as it was before a revocation. That an answer is the very latest cannot be proven: blocks appear only when there is
  work. A client for which this matters asks several nodes.

## Test vectors
[../test-vectors/v0/chain.json](../test-vectors/v0/chain.json) — transactions, blocks, results and state roots; state leaves
and proofs of presence and absence; the Poseidon2 hash, notes, nullifiers, the note tree.

[../test-vectors/v0/chain-run.json](../test-vectors/v0/chain-run.json) — blocks of a live network: shielded wallets with
proofs, an anonymous sender, shielded escrow with a dispute, a hidden review ticket, audit copies, documents
(with revocation), an issuer's successor, key rotation, equivocation.
They are executed from genesis in the same way, but before each block the implementation checks the transactions' proofs.
Together with `chain.json` they cover all kinds of leaves of the state root except joint purses, motions and wills.

## Open questions
- A node keeps validators' signatures under closure certificates in memory.
- Post-quantum security of the proofs (UltraHonk on elliptic curves) — open-questions.
