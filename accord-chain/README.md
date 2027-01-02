# accord-chain — the Accord Network

The project's own blockchain (ADR 0009, 0010). The money is Accord currencies (`¤THB`, `¤USD`…), which issuers issue
one to one against the national currency. It has no token of its own and no fees. Blocks are confirmed by accredited
organizations. A block is final at the moment it is decided, there is no rollback.

Other networks, their coins and bridges to them are not used. Only mechanisms are taken: the node consensus algorithm
(Tendermint). Signatures are the core's hybrid post-quantum ones (Ed25519 + ML-DSA-87, ADR 0019).

## What it can do
- **Node consensus** (`src/consensus.ts`) — the Tendermint algorithm, nodes' votes are equal.
  - A block is decided when more than 2/3 of the nodes have signed a precommit for it.
  - The network works as long as more than 2/3 of the nodes are honest and live: out of four, one can be lost.
  - **Blocks only when there is work:** an operation has arrived or a deadline has come. There are no empty blocks "by
    the clock".
  - Timers are only one-shot: the round timeout and the deadline of the nearest escrow.
- **The node list** — those accredited with the `validator` role. If an accreditation is revoked, the node drops out
  from the next block.
- **Issuers** (`src/state.ts`):
  - an organization with the role `reserve` attests the reserve (`reserve.attest`: amount and term);
  - an issuer issues (`issue`) only within the reserve minus its position;
  - redemption (`redeem`) is possible at any issuer of the currency; the issuer confirms the payment (`redeem.paid`);
  - **clearing:** an issuer that has redeemed money issued by others goes negative; the claim is settled by a transfer
    of the national currency between reserves and the receiver's confirmation (`clearing.settle`);
  - the sum of the issuers' positions always equals the money in circulation.
- **Transfers**, **escrow** under a signed agreement (the condition language of spec 05: facts, deadlines, deposits, an
  arbiter's rulings), **stakes**. The time of the conditions is the block time.
- **Operation limit — by passport.** The holder binds a passport (`passport.bind`); the limit is an allowance and a
  refill rate:

  | Who | Allowance | Per minute |
  |---|---|---|
  | without a passport | 2 | 2 |
  | a person (default) | 10 | 10 |
  | an organization (default, and accredited ones) | 120 | 600 |
  | own limit | from the passport claim `ops: { burst, per_min }` | |

  The limit does not concern amounts. A failed operation spends the limit too. A repeated operation is rejected, an
  operation is valid for 10 minutes from signing.
- **A node is not taken at its word** (ADR 0117). A client knows the network's name, which is bound to the genesis, and starts from its
  validators. Everything that concerns our deals, documents and ballots is checked with a proof against a block they signed.
- **Subscription instead of requests.** A participant connects to any node (`/watch`, a signed answer to the node's challenge) and gets a
  snapshot of their account, then the events of each block that concern them. They learn the result of their operation
  there too.

## Operations
An operation is a record signed by a participant, `{ v, chain, from, type, body, at, sig }`, with the signature over
`"accord/tx/v0\n"` ‖ JCS. Every operation goes into a block with its result: success or the reason for refusal.

| Operation | Who | What |
|---|---|---|
| `accredit`, `unaccredit` | the council of accreditors, by `k` votes | roles of organizations: `validator`, `issuer`, `verifier`… |
| `council.change`, `council.vote`, `council.withdraw` | the accreditors | another council, a vote for an open decision, a vote taken back (ADR 0177) |
| `passport.bind` / `passport.revoke` | holder / verifier | bind a passport / revoke it |
| `reserve.attest` | `reserve` role | an issuer's reserve: amount, term |
| `issue`, `redeem.paid`, `clearing.settle` | issuer | issuance, payment for a redemption, clearing |
| `issuer.succession` / `issuer.assume` | the council / successor | a departed issuer's position with its reserve passes to a successor (ADR 0068) |
| `redeem`, `transfer` | anyone | redemption at an issuer, transfer |
| `escrow.open`, `escrow.fact`, `escrow.deposit` | parties to the agreement | escrow (spec 05) |
| `stake.lock`, `stake.resolve` | owner / beneficiary | stake |
| `shield.escrow.open`, `.deposit`, `.fact`, `.claim` | the deal's role keys | shielded escrow |
| `shield.escrow.move` / `shield.move.out` | a role key in the destination deal / a one-time key | line move / hidden move |
| `shield.escrow.spend` | a role key in the destination deal | spending by power of attorney: the line is spent by its recipient |
| `tax.rate` | the jurisdiction's tax authority | the rates of tax in a deal for a currency by kinds, and the treasury (ADR 0099, 0135; `taxTerms`, `taxTermsCm`; for a returned purchase — `checkTaxBack`, ADR 0136); the recipient claims a taxable payout with the `claimtax` circuit, which also checks that the treasury can read its note ([src/taxseal.ts](src/taxseal.ts), ADR 0134); `Party.treasury(currencies)` gives the treasury's address and key |
| `vote.open` / `vote.cast` | organizer / one-time key | secret ballot: a vote with a passport tag (the `person` circuit), the result at the deadline (ADR 0100) |
| `group.open`, `group.join`, `group.sum` | the group's organizer | threshold groups |
| `fact.post` | anyone | a common fact that many deals refer to (ADR 0112) |

## How it is built
- `tx.ts` — operations and signatures.
- `state.ts` — the state and its transitions. Only integers and block time, so any node gets the same state from the
  same blocks.
- `block.ts` — blocks, votes, decisions. A block holds the hash of the state after it: every node executes the block
  itself and compares the hash.
- `consensus.ts` — node consensus.
- `node.ts` — a network node:
  - blocks are in `blocks.jsonl`, on startup the state is restored from them;
  - an operation queue;
  - links to other nodes over WebSocket `/p2p`. On startup a node connects to all known nodes; whoever starts later
    connects by itself. There are no timer-based retries;
  - a node that has fallen behind catches up from its neighbors' blocks and checks the decision (signatures of more
    than 2/3 of the nodes);
  - `/tx` — accept an operation, `/watch` — a participant's subscription, `/status` — the height and the node list (for
    the operator).
- `client.ts` — the client: sign, send, wait for the result by subscription.
- `money.ts` — writing amounts: `¤฿1 250.50`, `¤THB 1 250.50`.

## Shielded wallets (`zk.ts`, `wallet.ts`, `notes.ts`, `circuits/transfer`)
Zero-knowledge proofs: a circuit in Noir, UltraHonk proofs (Barretenberg, WASM).
- **A note** is money in a shielded wallet: amount, currency, owner, random number. The network holds only its hash in
  the note tree (depth 20, a million notes). The note itself is encrypted for the recipient without their name: a
  wallet recognizes its notes by trying to decrypt each new one.
- **A transfer** spends up to two notes and creates two new ones: to the recipient and the change to oneself. The proof
  shows that the notes are in the tree, belong to the sender, and the amounts add up. Which notes were spent, how much
  and to whom, the nodes do not see. Only nullifiers are visible: a repeated nullifier means a double spend, and the
  operation is rejected.
- **Entry and exit are open:** issuance to a shielded wallet (`shield.mint`: the amount is visible, the recipient is
  not), top-up from an open account (`shield.deposit`), withdrawal to an open account (`shield.withdraw`), redemption
  (`shield.redeem`). On redemption the holder is not named on the network: outside the network they present to the
  issuer a secret whose hash, together with the did of the holder, is in the operation. So the network knows how much money is in shielded wallets, and the
  sum of the issuers' positions still equals all the money.
- **The shielded wallet key** is derived from the Accord key: a person has one key.
- **A shielded address** is a did, the note owner (a field element) and the key the notes are encrypted for. It is passed to the payer
  directly, not published.
- **The common parameters** for the proofs are in `srs/` (4 MB, ADR 0178): nothing is downloaded, and the hash of the files is checked at every start.
  `bun run check-srs` checks them by mathematics.
- **The circuit:** `bun scripts/build-circuits.ts` builds `circuits/transfer/target/transfer.json`.

## Shielded escrow (`circuits/lock`, `circuits/claim`, ADR 0009 item 21)
"Claimed by whoever is entitled": the network does not pay out itself, it only marks which line can be claimed.
- **One-time role keys.** The parties sign the deal's operations with keys for this deal only. There are no
  participants' dids on the network.
- **Lock** (`shield.escrow.open`). The payer spends their notes and creates change and lines for their payouts (up to
  four per operation; up to eight payouts in a plan). **A payout line** is a hash: amount, currency, deal, number,
  recipient, payer, randomness. The network sees the plan's conditions (roles, facts, deadlines), but neither the
  amounts nor the recipients. The payer passes the **line opening** to the recipient (outside the network, sealed in
  the agreement). The recipient checks it before shipping: `Wallet.checkOpening`.
- **Facts** (`shield.escrow.fact`) are signed with the role's one-time key. An amount in a fact (for example, the
  actual amount of goods sold by weight, or the share in an arbiter's ruling) is a hash too: `commitAmount`.
- **Conditions** are computed by the network from the facts and the block time, as in open escrow. A line becomes "to
  be paid out" or "to be refunded". At a deadline this happens by itself: a block appears exactly at the deadline.
- **Claim** (`shield.escrow.claim`) — a proof. On payout the recipient gets the line's amount or the smaller amount
  from the fact, and the remainder goes to the payer. On refund everything goes to the payer. Who gets the money is
  fixed in the line: the recipient cannot be substituted. Each line is claimed once.
- **Deposits** (`shield.escrow.deposit`) work the same way: a party locks lines for the payouts it backs.
  - The insurance premium is the shop's deposit (`from_deposit: seller`), the cover is the insurer's deposit.
  - The arbiter's fee (`from_deposits`) is put in by any party, for example the one that opened the dispute.
  - A line's remainder and refund go to whoever put it in.
  - The condition "the deposit is at least" (`deposited`) is checked against the open lower bound of the sum of the
    lines from the deposit's proof.
- **Who pays the arbiter.** If several parties have backed a payout from deposits, one line pays: the deposit of the
  role named in the ruling (`forfeit_from`, the losing party). The other lines of this payout are refunded to those who
  put them in.
- **Limit.** One-time keys have no passport, so their operations spend the allowance of the deal itself: 32 operations.

## Deals together (spec 12 §Groups, §Line move, §Hidden move)
- **Threshold groups** (`group.open`, `group.join`, `group.sum`, the `groupsum` circuit, ADR 0088, 0089). Deals refer
  to a group; at `decide_at` the network decides the outcome: the participants are no fewer than the threshold, or the
  hidden sum of the admitted deals is not below the target (a proof for a batch of up to 32 deals, the amounts are not
  revealed). If it falls short, everyone is refunded.
- **Securities** (ADR 0091, 0092): a depository keeps securities by ISIN; orders are sealed and matched on a schedule
  at one price.
- **Line move** (`shield.escrow.move`, the `move` circuit, ADR 0094). A payout with `move: { fact, by }`: after the
  fact the line's payer moves it (in whole or in part) into a deal that the fact has named together with the hash of
  its plan and keys — opens it or makes a role's deposit. The remainder is a line in the source deal. The money does
  not leave escrow.
- **Pooled deal** (`pool: true`): the lines of many payers are moved into one; the first move opens it, the others are
  added without a role. The recipient gets all the lines; on refund each goes to its own payer.
- **Hidden move** (`move.hidden { within }`, `shield.move.out`, the `moveout` circuit, ADR 0095). The fact names the
  destination only by the hash `commit`; the network takes the payout's lines out at once as leaves of the note tree.
  The payer spends the leaf into the destination deal, naming neither the leaf nor the source deal. If not moved by the
  deadline, the payer takes it back (the destination need not be known). `Party` does this itself with a one-shot
  trigger, and after a restart (`/hidden?cm=`).
- `party.funding` — how to top up the wallet if it lacks money for a lock or deposit: payment from an account at an
  issuer (spec 12 §Issuer account, ADR 0102; the client is `accord-issuer`).
- **Spending by power of attorney** (`move.delegate`, `shield.escrow.spend`, the `spend` circuit, ADR 0097). The
  principal puts an amount into a deal in the representative's name; the representative spends it by moving it into
  deals — the line's recipient does the proving, while the money stays the payer's: refunds and the remainder go to the
  principal (the openings for them are `copies`).
- **After a restart** a party gets its open deals as a snapshot, and the outcomes of deals that closed without it with
  one `/closed?ids=` request (the `closed` event in `replay`).

## Person tag (`circuits/person`, ADR 0060)
The network's roll of people (ADR 0163): one entry for a person, however many passports they have. The tag is `H(secret, scope)` without a number: one person — one tag
in a scope. This is how a review carries a person's vote about a participant (`review-person.ts`,
`wallet.personProof`): a person has no second vote about the same participant.

## Hidden review (the same `person` circuit, ADR 0064)
Having closed a deal, a party adds a ticket with `review.ticket` (`party.ticket`): a leaf `H(H(secret), 0)` in the tree
of the review's subject. The review proves its leaf in this tree with the `person` circuit without naming the deal
(`review-hidden.ts`, `party.hiddenReview`): even the subject of the review does not know the author. The root is the
state leaf `["ticket_root", participant, root]`. A proof of a state leaf carries the **block header** (`blockHeader`):
their hash instead of the operations; the block id is the hash of the header.

## Light wallet (`light.ts`, `copy.ts`, ADR 0180)
`Party.open({ …, light: true })` — for a phone: the history of the network is not kept.
- The money is seen when its maker has told about it: `send` and `mintTo` return a `slip`; pass it on sealed, the recipient calls `party.receive(slip)`. `party.onMade` — every slip we owe to somebody.
- Paths are computed from whole chunks of the tree, events of deals come by groups: the node does not see which notes and deals are ours. `light: { via: [url] }` — send transactions through other nodes.
- `new WalletCopy(party, { did, url })` keeps an encrypted copy in a storage; `WalletCopy.restore(dir, keys, storage)` before `Party.open` brings it back. No copy — `party.restore()` reads the whole history once.

## One-time wallet (ADR 0066)
- `party.oneTime(keys, ref)` — a shielded wallet on a one-time key: its own address, with the owner's operation limit
  and audit copy. Money goes into it by a shielded transfer, the remainder goes back with `sweep(address)`.
- An example is paying for a search subscription (`accord-agent/examples/search-pass`): the indexer sees neither the
  person's did nor their address.

## Anonymous sender (`circuits/ratelimit`)
A per-passport limit without the sender's name, following the RLN scheme (rate limiting through proofs).
- **Enrollment in the list** (`passport.enroll`) — once, under one's own did with a passport. The leaf `H(H(secret),
  limit per minute)` goes into the network's list, the limit is taken from the passport. One passport — one leaf.
- **Anonymous operation.** It is signed with a new one-time key and carries a proof in `body.rl`:
  - the sender's leaf is in the list;
  - the tag is `H(secret, minute, k)` with k less than the limit. The network rejects a repeated tag, so no more than
    the limit per minute passes, however many keys one creates;
  - the proof is bound to the hash of the operation itself, it cannot be moved to another one.
- **What the nodes see:** only the tag of the minute. Who sent it is not visible. The result of an anonymous operation
  is sent to all subscribers: the sender is not named and would not learn their result otherwise.
- **A wallet** with an enrolled passport sends shielded transfers, withdrawals, redemptions and locks into shielded
  escrow this way.
- **Limitation:** the limit window is a minute of the network. The passport's "in a row" allowance does not apply here,
  the limit equals the number of operations per minute.

- **Revocation and expiry of a passport.** The network stores all the leaves of the list. When a verifier revokes a
  passport (`passport.revoke`) or a passport expires (at the beginning of a block, by network time), the leaf is zeroed
  and its branch is recomputed up to the root. Only the new root remains valid, so proofs built earlier do not pass,
  neither the revoked one's nor the others'. The others build new ones: the wallet sees the list change by
  subscription.

## Not there yet
- **Validators' signatures under closure certificates** are kept in the node's memory: after a restart they have to be
  collected again.


## Running
```
bun install
bun test                                   # state, issuers, limits, escrow; a network of 4 nodes; shielded wallets and escrow
bun run cli init --dir data --nodes 4      # keys of the nodes and the accreditor, genesis
bun run cli node --dir data --node 1       # node 1 (and likewise 2, 3, 4 — in separate processes)
```

## License
[Apache 2.0](LICENSE): free to use, change and adopt, including in commercial and government systems; the license
includes a patent grant from the contributors.

## Joint purse (ADR 0127)
[src/purse.ts](src/purse.ts), circuits `purselock` and `pursepay`: common money spent only by votes under the rules the network keeps (spec 12 §Joint purse).
`Party`: `openPurse`, `joinPurse`, `purseVote`, `changePurse`, `purseWallet`. Tests — `test/purse.test.ts`.
The assembly (ADR 0130): `openMotion`, `voteMotion`, `motion`; `replacePurse` — the money of a replaced purse moves on (ADR 0131). Tests — `test/assembly.test.ts`.

## Will (ADR 0133)
[src/will.ts](src/will.ts), circuit `inherit`: the money of a person's own wallet passes to the heirs after a registry's record and a time to object (spec 12 §Will).
`Party`: `makeWill`, `withdrawWill`, `objectWill`, `onWill`, `onInherited`; for a registry — `recordDeath`, `correctDeath`. A keeper's and an heir's part happens by itself. Tests — `test/will.test.ts`.
