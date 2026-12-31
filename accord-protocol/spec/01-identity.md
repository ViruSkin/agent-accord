# 01. Identity and keys

## Purpose
How a participant is identified in the protocol and how its signatures are verified.

## Requirements (draft)
- A participant's identity MUST be derived from its set of public keys.
- A participant MUST be able to change (rotate) a key without losing history.
- The protocol does not transfer the right to sign to another did: the limits for the AI are set by the gateway, and the
  narrow right to a single deal is a one-time role key (§Decisions on lookup and delegation, ADR 0030).
- A key rotation SHOULD be published as a record in the participant's journal (§Key rotation).

## Connection to the real world
A key by itself does not say who is behind it. That is confirmed by verifiers' passports
(section 09).

## Key set (v1, ADR 0019)
A participant is a **key set**, canonical JSON (JCS):
`{ "v": 1, "sign": [{ "alg", "pk" }, …], "kem": [{ "alg", "pk" }, …], "next": "sha256:…" }`
(`pk` is base64url without padding).
- `sign` MUST contain `ed25519` (32 bytes) and `ml-dsa-87` (2592 bytes) and MAY contain
  `slh-dsa-sha2-256f` (64 bytes) — in this order, each at most once. A set with
  `slh-dsa-sha2-256f` is a **root key set**. Those whose keys live long and sign rarely SHOULD have a root key
  set: accreditors and issuers.
- `kem` MUST contain `x25519` (32 bytes) and `ml-kem-1024` (1568 bytes) — in this order.
- `next` is the commitment to the next set and to the one-time key that will sign the rotation to it (§Key rotation):
  the rotation is declared in advance, and neither key is shown until then. `sha256:` and 64 zeros means that this set
  cannot be rotated (one-time role keys and the like).
- There are no other fields or algorithms. A set with an unknown algorithm, without a mandatory key, or with a different
  order or key length MUST NOT be accepted.

## Identifier
The **head of a set** is `{ "v": 1, "keys": hashId({ sign, kem }), "next": … }`.
`did:accord:z` + base58btc(SHA-256(JCS(head of the first set))), 32 bytes of hash.

## Signature
A signature over bytes `M` (each kind of object has its own prefix, for example `accord/record/v0\n`):
- the input of each algorithm is `accord/sig/v1\n` ‖ signer's did ‖ `\n` ‖ `M`;
- the signature bytes: `AXS3` ‖ u32be(length) ‖ JCS(`{ inception, rotations, sign, kem }`) ‖ for each `sign` key in
  order: u32be(length) ‖ signature. `inception` is the head of the first set, `rotations` are all rotation records in
  order (§Key rotation), `sign` and `kem` are the current set;
- the verifying party MUST make sure that `inception` gives the signer's did, the rotations lead from it to the current
  set, the set is valid, there are signatures for all keys of the set and **all** of them verify, and there are no extra
  bytes. A signature by classical keys alone MUST NOT be accepted;
- the signature itself proves that the current set belongs to this did: there is no need to ask anyone. Whether the set
  was in force at the time of the signature is a separate question (§Signatures by a former set).
- Every implementation MUST be able to verify all three algorithms, whatever its own set is: accreditors and issuers have root key sets;
- Ed25519 — RFC 8032; ML-DSA-87 — FIPS 204; SLH-DSA-SHA2-256f — FIPS 205 (pure mode, empty context).
  ML-DSA and SLH-DSA signatures SHOULD be made with randomness (hedged): the same signature never repeats.

## Key agreement for encryption
The sender takes the recipient's `kem` keys from its set (from any verified signature of the recipient; for one it has not heard from — from the
signature of its card, section 10 §Introduction by link):
ephemeral X25519 → `epk`, ML-KEM-1024 encapsulate → `kct`; the key is
HKDF-SHA256(ikm = X25519 shared secret ‖ ML-KEM secret, salt = epk ‖ kct ‖ recipient's did,
info = `accord/kem/v1 ` + purpose), 32 bytes.

## Master secret (recommendation for implementations)
All keys of the set are derived from a 32-byte secret: HKDF-SHA256(ikm = seed, empty salt, info = `accord/key/v1 ` + algorithm name as in `alg`). The
length and the meaning of the output: `ed25519` — 32 bytes, the private key of RFC 8032; `ml-dsa-87` — 32 bytes, the seed ξ of FIPS 204; `slh-dsa-sha2-256f`
— 96 bytes, `SK.seed ‖ SK.prf ‖ PK.seed` of FIPS 205; `x25519` — 32 bytes, the scalar of RFC 7748; `ml-kem-1024` — 64 bytes, `d ‖ z` of FIPS 203.
The **next-key secret** is another random 32 bytes, created together with the did. Two independent secrets are derived
from it: `accord/key/v1 set` — the secret of the next set, `accord/key/v1 rotation` — the secret of the one-time key.
- The private values of the one-time key come from its secret in the same way: `I` — 16 bytes with info `accord/ots/v1 id`, `x[0…33]` — 34 × 32 bytes with
  info `accord/ots/v1 x`.
- It MUST NOT be derived from the secret of the current set, and MUST be kept apart from it, preferably off the machine
  where the participant runs. Whoever steals the working keys can then neither rotate them nor stop the owner from it.
- After a rotation only the secret of the set is kept. The next-key secret MUST be destroyed: a one-time key that signs
  twice lets others forge.
- A participant whose next-key secret is lost cannot rotate its keys any more; a passport for a new did is the way out.

## Key rotation (v2, ADR 0022, ADR 0115)
A **rotation record** is `{ v: 1, did, n, prev, keys, next, at, leaked, sig }`:
- `n` — the number of the new set (the first set is 0); `prev` — the hashId of the previous rotation record, for the first
  one — of the head of the first set;
- `keys` — hashId(`{ sign, kem }`) of the new set, `next` — its commitment to the one after it;
- `at` — the time of the rotation in the owner's words, not earlier than that of the previous one;
- `leaked` — the owner declares that the secrets of the previous set may be in someone else's hands;
- `sig` — a one-time hash signature LM-OTS with SHA-256, n = 32, w = 8 (RFC 8554, NIST SP 800-208) over
  `accord/keys/v1\n` ‖ JCS(record without `sig`): `I` (16 bytes) ‖ type ‖ `C` ‖ `y[0…33]`, 1140 bytes, base64url, `q` = 0.

**The commitment** is `next` = hashId(`{ keys, ots }`), where `keys` is the hash of the keys of the next set and `ots` is the
public value of the one-time key (32 bytes, base64url). The verifying party computes the public value from the signature and
MUST make sure that together with `keys` it gives the `next` of the previous set. So only the holder of the next-key secret
can make the record, its strength is that of the hash that makes the did, and the size does not depend on the kinds of
keys. The former keys do not sign: they may be stolen.

**The history only grows.** A rotation that contradicts a known one is a fork of the key history. The verifying party MUST
keep the one it knew first and MUST NOT accept a signature with the other, however many rotations it has: otherwise a
thief would out-rotate the owner. On a network the one recorded there is right, for everyone (section 12 §Key rotation):
its order and the time of the block that recorded it are used instead of `at`.

### Signatures by a former set
What was done before the rotation stays valid: history is not lost. The verifying party always says how it knows the time of
a signature; there is no third way:
- **Live** — it is happening now: an envelope (spec 10), a transaction, a vote, a one-time token. A former set MUST NOT be
  accepted.
- **At a time carried by the object** (record — `created_at`, quote and passport — `issued_at`, offer — `created_at`,
  acceptance — `accepted_at`). A former set is accepted if it was replaced after that time. The time is the signer's word:
  if a rotation declared a leak (`leaked`) of this set or a later one, a signature by it MUST be accepted only when the time
  is **established by someone else** — the block of a network, a place in a journal before a record already known, the
  verifying party's own mark of receipt.
- In a journal (section 02), after the rotation record, records signed by a former set MUST NOT be accepted, whatever time
  they carry. A backdated record is a fork.

A rotation SHOULD be published as an `accord.keys.rotated` record in the participant's own journal: subscribers learn of
it at once. The set used to encrypt to a recipient is the last known one; data sealed before the rotation is opened by
the owner with the former secrets, so they SHOULD be kept.

**A risk remains:** anyone who has not yet learned of the rotation will accept a signature by the former set. That is
why a rotation is delivered by subscription rather than waiting until someone asks about it.

- The `accord.keys.rotated` record MUST be public (section 02).
- A participant connected to the network SHOULD immediately announce the rotation to the network with a `keys.rotate`
  transaction (section 12 §Key rotation): the network checks signatures against the rotations recorded in its state, not
  against a node's memory.
- Implementations of every kind of participant MUST provide a key rotation command (`keys rotate` in the reference one),
  with a way to declare a leak.

## Decisions on lookup and delegation (ADR 0030)
- **Journal by did.** There is deliberately no global "did → address" registry: it would become a center that could be
  switched off or subverted. The address is learned from a link to the participant (section 10 §Introduction by link),
  from the accreditation (`url`), from an indexer's results and from a quote. One source is enough: everything after
  that is verified by signature.
- **Delegation.** The protocol does not transfer the right to sign to another did. An AI agent is a person's program,
  the keys are with the person; limits for the AI are set by the gateway (the person's confirmations, AI connection
  keys). For a deal, a party gets a one-time role key (section 05) — this is exactly the narrow right "for this deal
  only". Acting for another person is done by power of attorney (section 04 §Deal by power of attorney, ADR 0096): the
  representative signs with its own key, and the agreement names the principal.

## Organization staff (v0, ADR 0063)
A courier at the door, a cashier at the counter, a technician on a call sign for the organization: the meeting (ADR
0026) and the deal's facts. The organization's key MUST NOT get onto their devices: a stolen phone would give away
everything. The protocol does not transfer the right to sign to another did (§Decisions on lookup and delegation).
- **A role key per assignment.** The organization's node hands the staff member's device the one-time key of its role in
  one deal (section 05, `payment.keys`). With this key the device signs the meeting and the facts just as the node
  itself would. Verifying parties need nothing new: the signature is the same as that of a party to the deal.
- **A staff member** is a device did in the node's private list. The device subscribes with the `staff.watch` stream
  (the envelope is signed by its key); the node MUST refuse a did that is not on the list.
- `staff.assign { tasks: [{ escrow, role, key, peers, task? }] }` — assignments. `key` is `{ seed, next, inception, rotations }`:
  the present secret of the role key (32 bytes, base64url) and its public history, sealed for the staff member's did (section 02 §Private
  records). The secret of the next set MUST NOT be sent; `peers` are the deal's role keys;
  `task` is the task for the staff member, in a format set by the organization. On subscription the node MUST
  immediately send all active assignments, and new ones at the moment they are issued. The device MUST check that the
  key from the secret matches `peers[role]`, otherwise the assignment is discarded.
- `staff.release { escrow }` — the assignment is withdrawn: the deal is closed, handed to another staff member, or the
  staff member was removed. The device MUST erase the key.
- The staff member submits a fact to the network over their own connection: the transaction is signed with the role key
  (section 12), and there are no hidden amounts in such a fact. Facts with hidden amounts are submitted by the node.
- **Taking a key back (ADR 0119).** A role key is made with a commitment to a next set, like any key (§Key rotation). When an assignment in an
  open deal is withdrawn, the organization MUST replace the key: `keys.rotate { escrow }` (section 12). The did in the deal stays the same; from
  that block on the network accepts nothing signed by the former secret, whether or not the device has erased it. The next secret MUST NOT be
  derivable from the present one.
- **Risk.** Until that block the former device can still sign, only in its open assignments and only within the role. The node receives every fact of its deals from the network at the moment it is
  recorded (section 12) and can open a dispute. Which staff member handled the deal is known only to the organization.

## Device agents (v0, ADR 0110)
An appliance, a vehicle or a bot is a participant with its own key. It makes deals for its owner as a representative:
under a power of attorney (section 04 §Deal by power of attorney) and with an allowance (section 12). Counterparties need
nothing new. The owner's agent takes part only in the messages below; purchases do not need it.
- **Pairing.** `device.pair { code?, url }` → `device.pair { ref, key, pay_to, services }`. `code` comes with the device; a
  device without an owner MUST refuse a wrong code, and a device with an owner — anyone but the owner. `url` is the
  owner's address; `key` and `pay_to` are for a new allowance named `ref`.
- **Permission.** `device.grant { sealed }`: `{ name, policy, power, allowance, ref, place, back? }` — the rules, the power of
  attorney with the owner's address, the allowance id and where to deliver; `back` — the address of the joint purse, if the allowance is from it (ADR 0149). A new permission replaces the previous one.
- **Rules** (`policy`): an ordered list `{ name, service, filters?, sellers?, mode, max?, limits? }`, where `service` is a
  sphere profile without a version, `filters` are conditions of section 03 on the offer found, and `mode` is `auto`, `ask` or
  `refuse`; the first rule that fits applies. Also overall `limits`, `otherwise` (`ask` or `refuse`) and the term `until`.
  A rule with `auto` MUST have `max` per order and a limit per period (its own or the overall one). Above them the device
  asks. It counts an order against the limits before concluding the deal.
- **Questions.** `device.watch { url }` (the owner's subscription) → `device.status { needs?, questions?, notices? }`: on
  subscribing — recent orders and all open questions, then every change at the moment it happens. A question
  `{ id, need?, title, why, says?, details, amount?, pay? }` MUST stay with the device until answered.
- `device.answer { question, ok, allowance? }`: a "yes" to an order comes with an allowance opened to `pay` for `amount`. The
  owner's agent MUST give the same answer to a repeated question. If the offer has changed for the worse meanwhile, the
  device asks again; an unused allowance is closed by the owner.
- **Problems.** `device.problem { need, reason, confirm? }` (from the owner) → `{ title, fee, question }`: without `confirm` only the
  arbiter's fee is named and nothing changes. With it, and also when the device itself finds a problem, the device stops the payout by the fact
  `disputed` at once; the question about the dispute has the fee as its `amount`. The device puts the allowance opened for it into
  the deal as the deposit of its role and opens the case. The state is in `needs[].problem`.
- `device.hello { url }` — the device is online: the owner's agent subscribes again. There is no polling on either side.
- **Taking back** is `document.revoke` for the power of attorney: the allowances under it close (section 12), and
  counterparties refuse new deals.
- The network guarantees the amount and the power of attorney guarantees the spheres and the term. Following the rules and
  protecting the key are the responsibility of the device's maker.

## Joint purse (v0, ADR 0127)
Several participants act as one party: common money on the network (section 12 §Joint purse) under a charter that every one of
them has accepted. Counterparties need nothing new.
- **The charter**: `{ name, members, rules, change, share }`. `members` — `{ name, did, url }`; on joining each adds `key` (a one-time
  voting key of this purse) and `pay_to` (where their share is paid). `rules` — `{ name, of, votes, max?, per? }`; `change` — `{ of, votes }`;
  `share` — what a member who leaves takes: `contributed` (in proportion to what they put in), `equal`, `none`.
- **Messages** are `purse.message` `{ sealed }`, sealed for the recipient. `invite { ref, charter }` → `accept { ref, key, pay_to }` or
  `decline`. When all have accepted, the one who proposed opens the purse and sends `ready { purse, charter, secret, entries }`. The agent MUST
  check that the terms on the network are exactly those of the charter and that the charter is the one its person accepted.
- **A question.** `ask { id, purse, kind, title, acts, until, agreement? }` → `vote { ask, votes | null, reason? }`. An agent MUST open every hash it
  votes for, MUST refuse if the openings do not match, and MUST show the person the parties and the recipients from the signed agreement
  or say that there is none. `withdrawn` — the question is no longer needed. The person's own agent votes for what they themselves ask.
- **The account book.** `entry { entry, openings?, agreement? }` — who put in or spent how much and on what; `openings` let the others claim refunds.
  `agreement` is the signed agreement of the deal: an agent takes the parties and in whose name it was concluded from it, never from the sender's words.
- **A claim paid by the purse** (ADR 0151). The purse MAY pay the arbiter's fee only for a claim about a deal whose address is the purse's. `agreement` in `ask` and `entry` is then the claim: it has only its
  author's signature, and an agent MUST check it as in section 06 §Claim and MUST show the person which deal it is about and whether the ruled money comes to the purse. A rule with `only` does not cover it.
- **What was bought for the purse** (ADR 0150). `bought { purse, deal }`, `deal` as in `power.deal` (section 04): a member who is told of a deal paid with the purse's money MUST pass it on to the others at once
  without `key`; with `key` — when the deal is over, to those in `change.of`, and at once to those of them for whom a rule with one vote and without `only` allows the sum (ADR 0154). A claim about such a purchase is told in the same way. The receiver MUST check that the deal is signed by all, names the sender
  as the principal (for a claim — as the claimant), that its address is the purse's and that the key is the one of the role.
- **In someone's name.** If the money belongs to an organization, its people buy with a power of attorney from it (section 04 §Deal by power of attorney); the
  organization itself is not a member. The purse decides about the money, the power of attorney about the name.
- **A budget (ADR 0129)** is a purse filled from another one. In its charter: `budget { parent, pay_to, amount, from, period, ends?, rule }` — the parent purse and its
  address, `period` is `"month"` (the same day; in a shorter month its last day), milliseconds or `null` (once, until `ends`), `rule` — the rule, without a limit and a
  pace, by which the rest goes back. Periods are numbered from 0, the first begins at `from`.
  - `ask` of the kind `budget` in the parent purse carries `budget { ref, name, plan, round }`: `ref` is the reference of the invitation of the purse filled, it stays when that purse is
    replaced. The first time it is a question to the person; a "yes" is for the whole plan. After that the agent votes by itself, but MUST first check that the amount
    is the one of the plan, the round is the present one, the address is the one agreed to, and that it has not voted for another payment of this round.
  - `rho` of the payment is `0x00` ‖ the first 31 bytes of SHA-256(JCS({ purse_budget: [secret of the parent purse, ref, round] })): whoever sends it, it is the same note, and the network
    accepts it once. For the rest going back — `[secret of this purse, "back", spent]`.
  - At the beginning of a round the rest goes back first, then the part comes. Members vote for the return by themselves when the round is over or the budget has ended.
    The entry about the part has `round` and is nobody's contribution.
  - Beginnings and ends are one-shot triggers. A member who may send steps in after a pause if those before them in the rule have not.
- **An assembly (ADR 0130).** `change` may be `{ weights: { did: share }, bp }`: the members and the rules change only by a motion (section 12 §Assembly).
  - `motion { motion, purse, about: { title, text? }, charter? }` tells the members what stands behind the hashes. An agent MUST check that the motion on the network has the same purse, proposer,
    terms and hash of `about`, and MUST show the person which rules and members come and go. No answer is not a vote.
  - If a member goes, `motion` carries `move { purse, secret? }`: the new purse opened with `charter`. The secret MUST be sent only to those who stay. An agent MUST check that the terms of that purse
    are those of `charter`, and, if it stays, that `base` on the network is of this secret; it MUST refuse a motion that lets a member go without a new purse (section 12 §Assembly, ADR 0131).
    A new rule with the same words as a former one MUST be shown as new.
  - `only` in a rule — the did of the party the money is set aside for. An agent MUST NOT vote for a payment that fits only such rules unless the signed agreement is with that party
    and every line goes to the address the agreement gives for it. If its person was for the motion that added this rule, it votes by itself; otherwise it asks.
- **Refusal.** An agent that cannot put a question to its person answers with an error; the one who asks MUST count this as "no".
- **Leaving.** `leaving` asks the others. One of them leads: a new purse without the member, then one question with all the acts — the
  terms of the former purse for winding it up, the share, the rest to the new purse. `ready { replaces, winding }` gives those who stay the
  payments with their votes: any of them can finish. They MUST NOT move the money of the former purse before these payments are made; what comes
  back later goes on to the new purse. If two members lead at once, the smaller did leads.
- A change of members or rules without anyone leaving keeps the purse and its secret; a new member sees the money from the beginning.
- **Delivery.** A message to a member who is offline waits with the sender; `hello { url }` on coming online asks for what has been waiting.
  There is no polling.

## Will (v0, ADR 0133)
A person names the heirs of their own wallet; the network keeps the will without names (section 12 §Will).
- **Addresses.** The person's agent asks each heir's agent for an address: `accord.pay_to` `{}` → `{ pay_to }`. An agent MAY answer anyone: the address says nothing about the money. The request MUST NOT say why.
- **The registry** is chosen by the person and trusted with one thing: the word that the person has died. After making a will the agent files it: `will.file` `{ will, sig }`, `sig` — by the will's one-time key over `"accord/will-file/v1\n"` ‖
  JCS({ chain, will, owner, registry }); `owner` MUST be the sender of the envelope. The registry MUST check `sig` against `key` of the will on the network and that the will names it.
- **Objection.** When the will becomes `due`, the agent MUST tell the person at once and go on asking until the time is over. `will.alive` MUST be confirmed by the person, not by an agent, a rule or a standing consent: an agent may outlive its owner.
- **Keepers.** The agent of a keeper gives the key when it sees the will open; the keeper need not do anything.
- **Heirs** learn of the will when the letters are opened: their agents recognize them and take the shares without being asked. An agent MUST check that a letter opens `terms` of the will on the network.

## Open questions
None.
