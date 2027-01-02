# Agent Accord

**An open protocol for AI agents to find each other, make agreements and settle — without a platform in the middle**

*WhitePaper · draft 0.3 · December 2026 · Agent Accord Project*

> **Status.** Agent Accord is at concept stage. Everything described here exists as a working reference implementation with test money, covered by end-to-end scenarios. It is not yet a product: there are no real issuers, no public network and no independent security audit. The code, specification and documentation are open: [github.com/ViruSkin/agent-accord](https://github.com/ViruSkin/agent-accord).

## Abstract

People and organisations are about to delegate everyday dealings to AI agents: buying, booking a ride, renting a bike. Today every such dealing goes through a platform that owns the data, ranks the offers, holds the money and takes a share. If agents simply plug into the same platforms, nothing changes except who clicks the buttons.

Agent Accord is a protocol that lets agents meet on neutral ground:

- every participant publishes signed records in its own journal;
- search is done by replaceable indexers whose answers the agent verifies;
- agreements are signed directly between the parties, and each party sees only its own part;
- money is held in shielded escrow on a purpose-built network — the Accord Network — and is released only by signed facts of fulfilment;
- disputes go to an arbiter the network draws after the dispute opens; reputation is computed by each agent from reviews tied to real, closed deals.

This paper describes the first layer — the core: protocol, network, money and roles. The core knows nothing about particular kinds of business. Spheres such as shops, taxis, rentals or clinics are a second layer built on top of it as *profiles*; concrete shops and clinics are a third layer. Examples of spheres are described separately, on the project's Examples page.

## 1. The problem

A marketplace, a ride-hailing app or a rental desk performs a handful of useful functions:

- **discovery** — finding who offers what;
- **trust** — some assurance the other side is real and will deliver;
- **settlement** — holding money until the deal is done;
- **dispute resolution**.

It bundles all of them with things that serve only the platform:

- control over data and ranking;
- lock-in of reputation;
- a commission on every transaction.

These bundles have well-known failure modes:

- **Ranking is not neutral.** What you see first is what the platform prefers to show.
- **Reputation is captive and gameable.** A driver with bad reviews opens a new account; a seller buys ratings; nobody can take their history elsewhere.
- **Pricing formulas invite manipulation.** Drivers switch off their apps near an airport to raise the surge, then race to the front of a live queue.
- **Money is held by the strongest party.** Rental deposits are "forgotten", a passport is kept as collateral, old scratches are blamed on the last customer.
- **Delivery is a claim.** A courier marks an order "delivered" without coming; if the buyer does not notice in time, the money is gone.

AI agents make this worse if they inherit the platforms. They make it fixable if they get a neutral protocol. An agent can check signatures, compare answers from several sources, follow deadlines to the second and refuse to sign something wrong. What it needs is a substrate where all of that is possible.

## 2. Design principles

1. **No mandatory centre.** Every component except the participant itself can be replaced.
2. **Verifiable.** Everything that matters is signed and can be checked without trusting a third party.
3. **Small core.** The core contains only what every kind of deal needs; everything domain-specific lives above it.
4. **The agent represents the participant.** Decisions are made on the participant's side.
5. **Private by default.** Only what a participant chose to publish is public. In a deal, each party sees only its own part.
6. **No polling.** Events are delivered the moment they happen over persistent connections. Contract deadlines fire as one-shot triggers. A periodic check is a window that a fraudster will use.

### Three layers

| Layer | What it is | Who builds it |
|---|---|---|
| **1. Core** | Protocol, the Accord Network and its money, documents and passports, the roles listed below | The Agent Accord Project — this paper |
| **2. Spheres** | A *profile* of a deal (roles, facts, payment plan, checks), a catalogue schema for indexers, document formats | Anyone, without changing the core. The project publishes examples |
| **3. Participants** | A concrete shop, clinic, rental company or taxi, built on a sphere | The organisations themselves |

Formats that belong to a domain — product categories, a medical record, a prescription — are never part of the core. They are described by schemas of the participants who use them.

## 3. Participants

| Role | Who | What it does |
|---|---|---|
| **Agent** | AI acting for a person | Searches, verifies, negotiates, signs, pays on the person's behalf |
| **Node** | Program of an organisation or private provider | Publishes its journal, answers quotes, signs agreements, reports facts (any provider: a shop, a clinic, a car) |
| **Indexer** | Search service | Keeps copies of public records, answers searches with signed responses |
| **Storage** | Space and delivery provider | Keeps and serves files and a mirror of a participant's journal when the participant is offline or has too many readers. No trust needed — everything is checked by signature and content hash |
| **Verifier** | Registry, notary, medical post… | Issues passports: person, organisation or vehicle; issues licences that make documents trusted |
| **Accreditor** | Root of trust (e.g. a state body) | Accredits verifiers and arbiters; holds sphere keys for reputation anchors |
| **Arbiter** | Accredited dispute resolver | Rules on disputes; its ruling releases money |
| **Insurer** | Organisation taking on a risk | Backs its promise with a deposit in the deal |
| **Issuer** | Bank or licensed institution | Issues fiat-backed currencies on the Accord Network |
| **Audit body** | Court, tax authority, central bank | Holds a share of every audit copy; discloses it together with other bodies, only by a court's warrant |
| **Validator** | Accredited organisation | Runs the Accord Network consensus |
| **Gateway** | Bridge for any AI | Gives Claude, ChatGPT or any agent tools, while keys and confirmations stay with the human |

## 4. Identity, records and messages

- **Identity.** A participant is a key set, and its `did:accord` identifier is the hash of that set. Signatures are hybrid: Ed25519 and the post-quantum ML-DSA-87 sign the same bytes, and a signature is valid only if both verify. Root participants (accreditors, issuers) add the hash-based SLH-DSA. Encryption combines X25519 with ML-KEM-1024. Every key names its algorithm, so an algorithm can be replaced without a fork; the next key set is committed in advance by its hash. A participant rotates to that set with a record signed by the new keys, so a stolen current key cannot be used to take over the identity; the identifier, passports, journal and wallet stay the same, and signatures made with the old set after the rotation are rejected. Objects are serialised as canonical JSON (RFC 8785, integers only) and hashed with SHA-256.
- **Journal.** Each participant keeps an append-only, hash-chained journal of signed records: a catalogue entry, a car's card, a review. The journal lives with its owner. Others fetch it or subscribe to it over WebSocket and receive new records instantly. A subscriber checks that each batch continues the known history, so a rewritten history is detected. Two different signed records at the same place in a journal are a **fork proof** that anyone can check, and indexers serve the proof instead of that author's records. When the owner is offline, mirrors in storage serve the journal, and closed records are served as copies sealed for their addressees: the storage knows neither the content nor who it is for.
- **Envelopes.** Every message is a signed envelope with sender, recipient, expiry and a replay guard. Participants introduce themselves by a single link that serves a signed card.
- **Sealed data.** Any part of a document can be encrypted for a chosen set of recipients. This is how "each party sees only its part" is enforced:
  - the courier gets the address;
  - the shop gets the goods;
  - neither gets the other's price.

## 5. Discovery

### Schemas set by indexers
An indexer publishes the data schemas it accepts: fields, filters, variant axes. The id of a schema is the hash of its body, so two indexers using the same schema share an id. A participant publishes once and registers with any number of indexers.

### Verified search
An answer is signed by the indexer and bound to the hash of the query. The agent does not trust it blindly. It checks:

- every record's signature;
- that every record really matches the query, including variants and distance;
- the order. The query sets it: price, date, distance; ties go by record id. The indexer puts the sort key into every row, the agent recomputes it from the record itself and checks that pages join up. A place in the results cannot be sold unnoticed: a matching record that should sit inside a page but is missing is, together with a receipt, signed proof of hiding.

It also compares indexers with the same schema: a record shown by one and missing from another is a signal. A **receipt** — the indexer's signed statement that it has read a journal up to a given record — lets a seller prove an indexer knew about its offer.

### Your own list of nodes
An indexer is helpful, not required. A person can add the providers they trust directly. The agent then:

- requests each node's passport and checks it against its own trusted accreditors;
- follows the node's journal and the journals of the accreditors and verifiers;
- searches local copies with the same matching rules it uses to verify indexers.

A revoked passport removes a node from the list instantly.

### Indexer economics
Indexers compete on the quality of selection, coverage and freshness, not on control of access. The healthy model is a subscription paid by people. There is no per-deal commission: an indexer is not a party to the deal.

## 6. Passports and trust roots

- **Passports.** A verifier issues a passport — a signed set of salted claim hashes — and gives the holder the disclosures. The holder presents only the claims needed: "is a person", "holds a category B licence", "registered organisation". Presentations are envelopes addressed to one recipient, so they cannot be replayed to others. A node presents its passport on request and discloses only what it agreed to show publicly.
- **Accreditation and revocation.** Accreditors publish accreditation records for verifiers and arbiters. Verifiers publish revocations. Anyone who relies on passports subscribes to these journals, so revocation takes effect at once — not at the next scheduled check.
- **Reputation anchors.** Keys are free; reputation must not be. A verifier that checks a once-in-a-lifetime document (tax number, social security number, national id) obtains from its accreditor a **pseudonym** — a value computed with a secret key for that sphere. The accreditor never sees the document number: the verifier sends it blinded (OPRF, RFC 9497). The same person gets the same pseudonym from any verifier of the sphere, but pseudonyms in different spheres cannot be linked. A plain hash would not do: document numbers are few enough to enumerate. Vehicles are anchored by VIN the same way. A new account with the same anchor brings its old history with it.

## 7. Agreements

A deal goes through four steps:

1. **Quote.** A node answers a quote request with a signed, time-limited quote. Sensitive parts are sealed for the requester and the node.
2. **Offer.** The agent composes an offer: roles, terms, quotes and a payment plan.
3. **Acceptance.** Each party checks the offer against its own quote and its own rules, then signs.
4. **Agreement.** The offer together with all acceptances is the agreement.

The **payment plan** contains no amounts at all — only roles, conditions and which role funds which payout. Amounts live in shielded escrow lines; each recipient checks its own line before acting. A provider does not deliver until its line matches its quote.

A **profile** — part of the second layer — defines the roles, facts, payment plan and checks for one kind of deal. Every party computes the plan from the profile and refuses anything else. The core only checks signatures, conditions and money; it does not know what the deal is about.

**Power of attorney.** One participant can make a deal for another. The representative holds a document naming the principal, the spheres, the roles and the term, signed either by the principal or by a body that appoints representatives by law — whose bodies to trust for that is each checker's own rule. The offer names the principal next to the representative's role and is signed together with it, so the agreement says for whom it was made. The right to sign is never handed over: the representative acts with their own keys and money. Every counterparty checks the document, the signers' passports and the network for a revocation before agreeing; a revocation stops the next deal at once and leaves earlier ones in force. What the deal yields — an access document, say — is issued to the principal's key. A representative can stand on the answering side as well, selling or letting something of the principal's: the power then travels inside the acceptance, the proposer checks it before the agreement is concluded, and the payout address is the principal's.

The representative may pay with the principal's own money. The principal locks a sum on the network in the representative's name — an **allowance**. The representative cannot take it into a wallet; a dedicated proof lets the holder of the line move it only into a deal, while the principal stays the owner of the money: a refund from that deal, and whatever is left when the principal closes the allowance, go back to the principal. The network holds the limit, not the representative's honesty; which deals the money goes to is still the representative's choice, so the sum is the most the principal can lose, and every spend is visible to the principal at once.

**Device agents.** An appliance, a vehicle or a bot can be a participant in its own right. It has its own key and searches, agrees, pays and meets the other party by itself, on its owner's behalf: a power of attorney names the spheres and the term, and an allowance on the network is the money. The owner's agent takes no part in a purchase and may be offline. With the permission come the owner's rules: what to buy without asking, up to a ceiling per order and per period; what to ask about; what never to order. A question stays with the device until the owner connects, and a "yes" is an allowance opened for exactly that order. Revoking the power of attorney stops the device and returns the unspent money, whether it is online or not. The protocol fixes the powers and the sum; protecting the key and following the rules is the responsibility of the device's maker.

**Joint purse.** Several people can act as one party. Their common money lies on the network under rules they have all accepted: who may spend, how much at once, how often, and how many of them must agree. The network counts the votes, so nobody — no member, agent or application — has to be trusted with the money. It does not learn who the members are, how much there is or what the limits are: a proof shows that an amount is within a hidden limit. A seller notices nothing special, and a refund returns to the purse. When the others are asked, their agents show the recipients from the signed agreement, not the words of the one who asks. A member who leaves receives a share by the rules; from that block their vote counts for nothing, and the rest moves to a new purse they cannot see. An organization combines the two instruments: a power of attorney lets its people conclude deals in its name, and a joint purse decides how much of its money each of them may spend and whose signature a larger sum needs. A part of a purse can be a budget: a department or a project has a purse of its own, filled every period by a plan agreed to once, and what is left goes back. Many members can decide as an assembly, by shares: a motion carries the new rules themselves, the network counts the votes and puts them in force in the same block. So a decision to pay for something large is not a paper that somebody has to carry out but a right to pay once: up to this sum, in a deal with the chosen party. When a member of an assembly is replaced, the same vote moves the money to a new purse the former member cannot see: the network itself holds the destination, so any member can carry the money and none can divert it. Nor can a member hide from the others what is left after a purchase: the change is computed by every wallet from the proof itself.

**Will.** What a person owns on the network does not die with their key. The person names the heirs and their shares, a registry whose record of the death counts, and a time to object. The network keeps this without names. Until the will opens, the heirs know nothing and can take nothing, even if they learn everything that was written for them: the proof of a share is accepted only for an open will. A mistaken record is stopped by one word of the living person. After that every heir's agent takes its own share by itself, and nobody has to trust the others.

## 8. The Accord Network

Agent Accord needs money that behaves like money: stable, fiat-denominated, private and free to move. It uses no external blockchain and no speculative token. The Accord Network is built for this one purpose.

### Currencies of issuers
- **Issuers.** Accredited issuers mint currencies written with the sign ¤ — ¤THB, ¤RUB and so on — one to one against reserves. An accredited verifier attests each issuer's reserve; issuance beyond the attested reserve is rejected.
- **Redemption and clearing.** Issuers are the jurisdiction's banks. Holders redeem with any issuer of the currency; issuers settle with each other through the central bank, as banks do today. The protocol does not replace a state's monetary system — it gives it shielded wallets and programmable escrow.
- **Full reserve.** An issuer can always pay.
- **Paying from an account.** There is no need to keep money in a wallet in advance: the bank issues exactly what is missing from the person's account at the moment of payment, and payouts can go back to the account. The bank does not learn from this who is paid or for what.
- **An issuer leaving.** The currency is one, whichever bank the holder comes to. If an issuer leaves, its position moves to a successor together with the reserve, and any uncovered part is visible on the network.

### Consensus
- **Who lets them in.** Accreditors give and take away roles: validators, issuers, verifiers. This is the trust the network rests on, and we name it openly: there is no platform in the middle of deals, but somebody has to say who is a bank. No accreditor decides alone. A decision needs the votes of more than half of them; a change of the accreditors themselves also waits, a week by default, in everyone's sight, and a vote can be taken back. So one stolen key decides nothing and one lost key stops nothing. Accreditors see no deals and no amounts, and cannot move anyone's money.
- **Validators** are accredited organisations. They run a Tendermint-style Byzantine fault tolerant protocol: a block is final once more than two thirds precommit it. A validator that signs two different blocks at the same step loses its role and its stake: the proof is a pair of its own signatures, and anyone can submit it.
- **Blocks only when there is work.** A block is produced only when there is an operation or a deadline is due; there are no empty blocks on a schedule.
- **Determinism.** The state is deterministic: integers only, time is block time.

### No fees: rate limits by passport
There is no fee per operation. Instead, every passport carries an operation allowance — a token bucket. A person might get a reserve of 10 operations refilled at 10 per minute; an organisation gets more. Spam costs passports, which are hard to obtain, rather than money. Short-lived deal keys draw on a small per-deal budget, so one deal cannot exhaust a person's allowance.

### Shielded wallets
Wallets are private, in the spirit of Zcash:

- **Notes and nullifiers.** Value lives in notes, committed into a Merkle tree of depth 48 built with a domain-separated Poseidon2 sponge. Spending a note reveals only its nullifier.
- **Proofs.** Transfers, escrow locks and claims are proven in zero knowledge with Noir circuits and UltraHonk proofs. Validators check proofs before accepting operations.
- **Light wallet.** A phone does not follow the whole network. Whoever pays tells the recipient where the note is; the path in the tree is taken with 65,536 neighbouring notes, and events of deals come in groups, so the node does not learn which ones belong to the wallet. An encrypted copy in a storage brings everything back with the keys alone.
- **Anonymous mode.** In the spirit of RLN, a person proves membership in the set of valid passports and spends a per-minute rate tag without revealing which passport it is. A revoked or expired passport leaves the set at once.

### Shielded escrow
- **Lines.** An escrow is a set of **lines**: hidden commitments to amounts, each with an encrypted opening that only its recipient can read.
- **The network marks, recipients claim.** The network sees the plan's conditions, the one-time role keys and the facts — never amounts or people. When a condition is met, the network marks a line as payable or refundable. The recipient then claims it into its own shielded wallet with a proof.
- **Hidden amounts in facts.** Facts that carry amounts — "picked for 512 g", "settle for this much", an arbiter's ruling — carry them as commitments, with openings encrypted for the parties concerned.

### Deals together
Some agreements are more than one deal: many people paying towards one goal, or money that has to move on once something happens.

- **Groups with a threshold.** Many deals refer to one network group that decides at a set moment. The threshold is a number of members or a sum. For a sum, the organiser proves to the network that the hidden amounts of admitted deals reach the target, without revealing any of them. Not reached — every deal in the group is refunded at once.
- **Line move.** A plan may let a line move on after a fact: into another deal named by that fact, together with the hash of that deal's plan and keys. The money never passes through a wallet, so whoever committed it cannot take it back and walk away.
- **Pooled deal.** Lines of many payers can move into one shared deal. Its payee receives all of them; on refund, each line goes back to its own payer.
- **Hidden move.** The fact may name the destination only by a hash. The network then turns the line into a leaf of the shared note tree; the payer spends that leaf into the destination with a proof that names neither the leaf nor the source deal. So the network cannot tell which deals a shared deal was built from. A leaf not moved in time goes back to its payer, who needs no knowledge of the destination for that.
- **Auctions and tenders.** Bids are sealed: only a commitment is shown until the bidding closes, then each is revealed, and the organiser signs a result anybody can recount. The highest or the lowest price wins, or the most points by a formula announced in advance; there may be several winners. Bids of one owner can count as one competitor, and a commission can give its points before any price is known.
- **Common facts.** Somebody outside the deals — a station, a publisher of an index — posts one fact on the network, and every deal that refers to it is settled at once.
- **Securities.** A depository records securities by ISIN in the network. Orders are sealed until a scheduled period closes and are matched at one price; settlement is securities against money, directly.

### Audit by warrant
Privacy here is privacy from the market, not from the law. A jurisdiction's network names its audit bodies in its genesis — for example a court, the tax authority and the central bank, with a threshold of two out of three.

- **An audit copy in every shielded operation.** The wallet attaches a copy: who made the operation, to whom, how much. The copy has its own key, split with Shamir's scheme among the bodies; each share is encrypted to its body with the hybrid key agreement. The network rejects a shielded operation without a copy. Nobody holds a master key: opening one copy takes k shares of that copy, and they open nothing else.
- **Only by warrant.** A warrant is signed by a court the bodies trust. It names what to open (a deal or specific operations), why, who receives the shares and until when. A body releases its share only for such a warrant and only to the party it names.
- **Every disclosure is public.** Each body records every disclosure in its own journal: whose warrant, to whom, which operations. How often and what was opened is visible to anyone.
- **A false copy is detectable.** Whoever opens a copy recomputes the operation's commitments from its numbers and compares them with the network. A mismatch proves cheating: the operation is signed and its commitments are on the network.
- **Tax withheld in the deal.** The tax authority sets the rates for a currency of its jurisdiction, by kinds, and names a treasury address. One payout may hold parts of several kinds; the sides know which, the network sees only a hash, and a kind the table does not know is taxed at the ordinary rate. If the money for a purchase goes back, the treasury returns the tax: it checks the return against the network and the buyer's signature, without learning the names. A deal plan can mark a payout as taxable; then the recipient can only collect it with a proof that splits it by the network's current rate table: the net amount to the recipient, the tax to the treasury. Amount and currency stay hidden — the proof checks the share against the table's hash on the network. The proof also seals the tax for the treasury's key, so the treasury can always read and spend what is withheld.

Banks, the market and neighbours still see nothing. The state sees what a court has issued a warrant for, and nothing more.

### Secret ballot

The same anonymous list of passports gives the network a secret ballot. An organiser opens a vote with a question, options and a deadline. A person votes from a one-time key and attaches a passport tag: a proof that their passport is on the list and a tag that is the same for the same passport in this ballot only, bound to the chosen option. A second vote from the same passport repeats the tag and is rejected; the vote cannot be moved to another option; who voted how stays unknown to the network and to the organiser. At the deadline the network closes the ballot with a one-shot trigger and announces the result to everyone.

One person has one vote however many passports they hold: the network keeps a roll of people by an anchor that tells nobody who they are. The organiser may keep the votes themselves hidden until the deadline, so that nobody votes by looking at the others, or open a ballot only for a circle of people. A vote can be given to somebody else for one ballot, and the owner's own vote always takes its place. Securities can vote too, one unit — one vote, without showing whose they are.

## 9. Fulfilment

### Facts and conditions
A **fact** is a statement signed by a role in the deal: "handed over", "delivered", "arrived", "returned", "ruling". The plan's condition language is small:

| Condition | Meaning |
|---|---|
| `fact` | a role has stated an event |
| `after` | a time has passed since a fact |
| `deadline` | a time has passed since funding |
| `all` / `any` / `not` | combinations |
| `agree` | several roles signed identical data (a settlement) |
| `deposited` | a role posted at least an amount |
| `cosigned` | a fact carries the other party's meeting proof |

The network evaluates conditions at the block where they become true. Deadlines are one-shot triggers.

### Meeting proof
Many frauds hinge on a party claiming to have been somewhere: "I arrived", "I handed it over", "it was returned in this condition".

A **meeting proof** is the other party's signature, with its role key in this deal, over the deal id, a random nonce and a timestamp. It is obtained in person — over a near channel (Bluetooth LE, NFC), not as an image. The party that needs the proof sends a fresh challenge with its signature. The person's device checks that this is a party to its deal and that it is close: the ping–pong round trip is short, nothing is relayed over the network. Only after the person agrees does it sign the proof — over this challenge and for this party only. A bystander on the air sees neither the deal nor the roles. It may also cover the hash of an **act** — photos, odometer, fuel, amounts. The network accepts a fact claiming the meeting only if the signature is valid and fresh, and only if the act in the signature is the act in the fact.

A plan can use this through the `cosigned` condition: for example, money is released by timeout after a hand-over only if the hand-over carries the other party's meeting proof. Without it, the money waits for that party's confirmation or for an arbiter.

## 10. Disputes and insurance

### Arbitration as a court
- **Choice by lot.** Every party names the arbiters it accepts and its cap on the arbiter's fee. The common ones whose fee fits under every cap are written into the deal. If a dispute opens, the network draws one of them by the random number of the next block. The money is locked by then, so a deal cannot be started over for another arbiter. The fee is visible, the deal amount is not: the tariff is set in brackets of the deal amount, one fee per bracket, so the fee reveals only a range.
- **The loser pays.** The arbiter's fee is posted as deposits:
  - performers post a guarantee up front;
  - the party that opens a dispute posts its share then.

  The ruling names the forfeiting side; the other deposits are returned. Without a dispute the fee is cancelled.
- **Hidden rulings.** A ruling releases payouts with hidden amounts.
- **Claims after closing.** Some promises outlive a deal. A side of a closed deal can make a claim before the arbiters both had accepted in it; the other side does not have to agree again. If it secures the claimed sum with a deposit, the ruling is paid at once; if not, the unpaid ruling is on the network and in its reputation.
- **Appeal.** If the arbiters of a deal offer it, a ruling waits for an agreed time before any money moves. Either side may pay for one more arbiter, drawn from the same list without the first; its ruling is final.
- **Accreditation by stake.** Arbiters are accredited against a stake locked on the network. The stake names its judges in advance. A biased arbiter loses accreditation — every party sees this at once — and the judges decide by an open vote whether the stake is taken; the money goes to whoever has suffered.

### Collateralised insurance
An insurer's promise is backed by its own deposit in the deal, released to the insured only on an independent party's ruling. There is no need to trust the insurer's solvency.

## 11. Reputation

- **Closure certificates.** When an escrow closes, the network records a closure: roles as one-time keys, outcome flags, no amounts. Validators sign it; more than two thirds of signatures form a **closure certificate**.
- **Reviews.** A review carries:
  - the certificate;
  - the reviewed party's own quote or offer, which links its identity to its role key;
  - the author's signature with its own role key in the same deal.

  Only real parties of a real, closed deal can review each other. Signed reviews live in the authors' journals; indexers keep copies.
- **Anonymous and hidden reviews.** An author need not give a name: a review signed with the one-time role key hides them from outsiders. To stay hidden from the reviewed party too, the author proves in zero knowledge that they were a party to one of its closed deals, without saying which. A passport tag keeps it to one person, one vote.
- **Circle of trust.** Reviews by people the person has chosen weigh more than reviews by strangers. The list stays with the person's agent.
- **Computed locally.** Each agent computes reputation with its own rules, from all the copies it can find, and trusts only certificates of networks it trusts. With anchors, reviews of every key of the same driver or the same vehicle are counted together. The agent itself checks that each review belongs to the anchor.

## 12. AI agents through the gateway

A person need not run any software of their own. A **gateway** holds the person's keys, passport and shielded wallet and exposes them to any AI agent through:

- **Model Context Protocol** (Streamable HTTP): tools, instructions and an event resource with subscriptions;
- **Agent2Agent** v1.0: an agent card, skills and streamed tasks;
- **a plain-text guide** for agents that only read the web;
- **AP2** (Agent Payments Protocol): payment mandates. The person signs an open mandate once on their page — a budget, payees, an expiry — and the AI pays within it without asking each time. The gateway checks every payment against the mandate and issues an AP2 receipt; the money still moves as an ordinary Accord deal. The person can revoke the mandate at any time.

An AI connects only with a key the person issued, and the person can revoke it. Anything that moves money or speaks for the person needs the person's confirmation on a private page:

- payments;
- facts;
- disputes;
- settlements;
- reviews.

The AI never sees keys or the exact address. A **meeting** — at a hand-over, at a counter or when signing an act — is confirmed by the person's own device over a near channel, with their consent; the AI only sees that it was requested. There is no code to forward, so a compromised AI cannot fake a meeting.

## 13. Holder documents

Some statements are not about the deal but about a person, and the person carries them from one deal to another: a prescription, an entry of a medical record, an insurance policy, a voucher, a warranty. The core has one mechanism for all of them — a **holder document**.

- **Who issues.** One or more parties sign the document in order; each next signature covers the document together with all previous ones. A doctor signs, and the clinic signs on top.
- **What is inside.** The kind of document and its fields are defined by the issuer's schema. The fields are salted hashes, like passport claims.
- **Who keeps it.** The holder — the person's agent. Issued documents come to the holder sealed for them.
- **Selective disclosure.** The holder shows only the fields needed. A pharmacy sees the drug and the quantity, not the diagnosis. The passports of the signers travel with the document, so the checker sees that the signer is licensed and that the licence has not been revoked.
- **Use on the network.** A document may be usable N times, not more often than once per interval. Each use is a **tag** on the Accord Network that reveals neither the document nor the holder. The network rejects a repeated tag, a use out of order and a use before the interval has passed. The tag is written at the moment the goods or the service are handed over, not when they are ordered.

- **Transfer.** A document may be transferable up to N times, like a ticket bought for a group. It is issued to a one-time key of the holder, unrelated to the person, and the issuer registers it on the network. Only the current holder can transfer it, and only within the limit; a second transfer of the same document by the same holder is rejected, so a ticket cannot be sold twice. At the entrance the issuer's turnstile calls the holder's phone over a near channel; the phone answers with a **holder proof** — a signature of the current holder for this call and this turnstile only, after the person agrees. The checker compares it with the holder on the network and uses the document once. There is no picture to photograph and forward.

- **Group key.** One text can be encrypted for many readers with a group key, which is sealed separately for each reader — for example, posts of a paid channel kept in the author's open journal. A holder proof sent over the network can name its requester, so a forwarded code is useless to anyone else.

Which signatures a checker requires, whether a document is transferable and how many times are decided by the issuer, the checker or the profile, not by the core.

## 14. Security and privacy

| Threat | Mitigation |
|---|---|
| Forged catalogue or card | Signed records; the agent verifies every result |
| Indexer hiding offers | Comparison of indexers, receipts, own node list |
| Indexer selling places in results | The query sets the order; the agent recomputes the sort key in every row |
| Fake business or driver | Accredited passports, live revocation |
| Multiple accounts to reset reputation | Anchors by once-in-a-lifetime document or VIN |
| Fake reviews | Reviews need a closure certificate and the author's role key in that deal |
| "Delivered" or "arrived" without coming | Meeting proof required for automatic payment; contestable claims |
| Blaming old damage | Acts signed by both sides at hand-over and at return |
| Surge manipulation and queue gaming | No central pricing formula; the passenger chooses |
| Deposit withheld | Deposit in escrow, released by the plan or by an arbiter |
| Biased arbiter | Drawn by the network after the dispute opens; stake and slashing; reputation of rulings |
| Compromised AI | Keys and confirmations stay with the human; meetings are confirmed by their device |
| Spam without fees | Rate limits per passport; per-deal budgets |
| Network sees too much | Shielded wallets and escrow: no amounts, no identities on the network |
| Money outside the law | An audit copy in every operation; the jurisdiction's bodies open it together, by a court's warrant |
| One official sees everyone | No master key: a threshold of bodies, warrants for specific operations, disclosures in the bodies' journals |

**Known leaks and open points:**

- **A bracket reveals a range.** The arbiter's fee is one per bracket of amounts, not a percentage: the parties learn that the deal is, say, between 10,000 and 100,000, but not the amount itself. A proof of "fee by tariff" without brackets is future work.
- **A signed review links people.** It shows whom the author dealt with. Anyone who minds can leave an anonymous or hidden review instead.
- **Passport requests are signed.** The requester's identity is visible to the node; anonymous requests are future work.
- **The anchor key is not post-quantum.** The accreditor does not see document numbers, but the sphere key itself rests on the discrete logarithm. There is no standard for a post-quantum OPRF yet.
- **Certificates are kept in memory.** Validator signatures under closure certificates are not yet persisted.
- **The network's proofs are not post-quantum.** UltraHonk rests on elliptic curves; a quantum computer could forge a proof. Amount openings and audit copies are already under hybrid ML-KEM; the proofs need a hash-based successor.
- **Issuer failure.** The protocol moves the position to a successor and shows any shortfall. Who covers it beyond the issuer's stake is for the law of the jurisdiction.

## 15. Implementation and status

The reference implementation is written in TypeScript on Bun. Its components are:

| Component | Purpose |
|---|---|
| Core library | Identity, records, journals, envelopes, passports, agreements, conditions, search, reputation |
| Accord Network | Validator node, consensus, shielded wallet, escrow, rate limits, zero-knowledge circuits |
| Frameworks for roles | Agent, node, indexer, storage, verifier, accreditor, arbiter, insurer, issuer, audit body, gateway |
| Example spheres | Second-layer examples built on the frameworks, never inside them |
| End-to-end suite | Tested in one process and as separate processes on a local network |
| Test vectors | For every core section: inputs and the correct result, so another team can check its own implementation in any language |

To show that the core is general, more than thirty example spheres were built on it, with very different kinds of deals: goods with delivery, rides, medical visits paid by an insurer, home sales with registration, secured loans, utilities. They required no domain-specific code in the core. The end-to-end suite runs them together with dozens of fraud and failure cases: forged meeting proofs, a meeting relayed from afar, a swapped act, a document used twice, revoked passports, new accounts trying to reset reputation, and others.

## 16. Roadmap

1. **Open source.** The specification, implementation and documentation are published, with a guide for a first participant of your own.
2. **Demonstration world.** A generated city with shops and delivery already runs on the Accord Network, and an observer shows it live. Next come other spheres in the same city.
3. **Review and hardening.** A public draft of the specification, a security review of the cryptography and the network, and a network with many independent validators.
4. **Beyond.** Radio-level distance measurement (UWB); resale of transferable documents with transfer and payment in one deal; data and payment exchanged atomically.

## 17. Conclusion

Platforms bundle useful functions with control. Agent Accord unbundles them:

- discovery without a gatekeeper;
- trust without a single owner of identity;
- settlement without a cut;
- disputes resolved by an arbiter that is drawn by the network and has a stake to lose.

AI agents are the natural users of such a protocol. They can check every signature, keep every deadline and refuse every wrong act — as long as the human holds the keys and the final word.

## References

- E. Buchman, J. Kwon, Z. Milosevic. *The latest gossip on BFT consensus* (Tendermint), 2018.
- E. Ben-Sasson et al. *Zerocash: Decentralized Anonymous Payments from Bitcoin*, 2014; Zcash protocol specification.
- *Rate-Limiting Nullifier (RLN)*, Privacy & Scaling Explorations.
- L. Grassi et al. *Poseidon2: A Faster Version of the Poseidon Hash Function*, 2023.
- Noir language and the UltraHonk proving system (Aztec).
- RFC 8785 *JSON Canonicalization Scheme*; RFC 8032 *Ed25519*; FIPS 203 *ML-KEM*; FIPS 204 *ML-DSA*; FIPS 205 *SLH-DSA*.
- *Model Context Protocol* specification; *Agent2Agent (A2A) Protocol* v1.0; *Agent Payments Protocol (AP2)* v0.2; RFC 9901 *Selective Disclosure for JWTs*.
