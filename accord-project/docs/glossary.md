# Glossary

Shared terms for all Accord repositories. A new term is added here first.
Status: ✅ accepted · 🟨 proposed, awaiting confirmation · ⏸ deferred (outside the first version)

## Core

| Term | Definition | Status |
|---|---|---|
| Participant | A person or organization that has an identity in Accord. | ✅ |
| Agent | An AI that represents a **person** and acts on their behalf: searches, compares, negotiates, signs. | ✅ |
| Power of attorney | A document held by a representative (`accord.power`): on whose behalf and within what limits (spheres, roles, term) they make deals. Signed by the principal or by the body that appoints representatives by law; revoked by a network transaction (ADR 0096). | ✅ |
| Principal | The one for whom a representative makes a deal under a power of attorney: the agreement names them, and the result of the deal is theirs (ADR 0096). | ✅ |
| Representative | A party to a deal that takes a role for the principal: with its own keys and money, and with the power of attorney in the offer (ADR 0096). | ✅ |
| Allowance | An amount of the principal's money on the network in the representative's name: the representative spends it only by moving it into deals, refunds and the remainder go to the principal; the principal closes it (ADR 0097). | ✅ |
| Joint purse | Common money of several people on the network: it is spent only by the votes its rules ask for, and no member can take it alone beyond them (ADR 0127). | ✅ |
| Purse charter | What the members of a joint purse have agreed to: who spends how much and with how many votes, who changes the rules, what a member who leaves takes (ADR 0127). | ✅ |
| Budget | A joint purse filled from another one by a plan: every period anew, the rest goes back; its people cannot spend more and do not see the parent purse (ADR 0129). | ✅ |
| Assembly | All members of a joint purse deciding by weights (shares in a building, in a cooperative): the network counts, and what is adopted is in force at once (ADR 0130). | ✅ |
| Will | Who gets the money of a person's own wallet, and in what shares. It opens by a record of the registry the person has chosen, if the person does not object in time (ADR 0133). | ✅ |
| Keeper of a will | Whoever holds the key of the sealed letters to the heirs and gives it when the will is open; learns nothing from it (ADR 0133). | ✅ |
| Motion | A proposal to an assembly: a decision in words, or new rules and members of the purse (ADR 0130). | ✅ |
| Device agent | An appliance, vehicle or bot that is a participant with its own key: it searches, agrees and pays by itself for its owner, under a power of attorney and from an allowance (ADR 0110). | ✅ |
| Owner's rules | What a device agent buys without asking (with a ceiling per order and per period), what it asks about and what it never orders (ADR 0110). | ✅ |
| Indexer | A database an agent turns to when searching for goods, services and so on. Holds copies of participants' public records. It is not a source of truth and can be replaced without loss. Not required for a deal (ADR 0011). | ✅ |
| Own node list | Nodes (shops, delivery services) that a person has added themselves, without an indexer. The agent itself checks their passports, is subscribed to their journals and searches copies of their records. A node with a revoked passport drops off the list at once. | ✅ |
| Reputation anchor | A passport claim that is the same for one participant no matter how many dids they create: a pseudonym based on a document issued once in a lifetime, or a number that cannot be changed (VIN). Reputation is counted by the anchor, not by the did (ADR 0012). The accreditor computes it blindly, without seeing the number (ADR 0067). | ✅ |
| Meeting proof | A party's signature with the key of its role in the deal, obtained nearby — over the near channel, in response to the other party's challenge and only for that party (ADR 0026): proves that the parties met. It is placed in a fulfillment fact (the `cosigned` condition, spec 05). Adopted for boarding a taxi, "delivered" and handover at pickup, clinic visits, and handover and return in rental (ADR 0012). | ✅ |
| Near channel | A link between two devices close to each other — Bluetooth LE, NFC; it carries the meeting challenge and the round-trip measurement (ADR 0026). | ✅ |
| Meeting challenge | A fresh random number from the party that needs the proof, with its signature; the proof is signed over it (ADR 0026). | ✅ |
| Pickup | A way of receiving goods in commerce: the buyer collects the order themselves at the shop's location (a shop or a pickup point, not a warehouse); no delivery and no address. The handover is the shop's `collected` fact with a meeting proof; not collected by the deadline — a full refund. | ✅ |
| Order cancellation | The buyer's `cancel` fact before the order is handed to the carrier or the buyer: the network returns the money at once (ADR 0041). | ✅ |
| Purchase return | A separate deal in which the shop pays: money to the buyer once the shop's terminal has confirmed at the counter that the goods were taken back (ADR 0041). | ✅ |
| Warranty retention | A part of the price of the last stage of work that waits for the end of the warranty: no claim — it goes to the contractor, an unremedied claim — to the client (ADR 0042). | ✅ |
| Change order | A change to the work along the way: a separate deal that refers to the main one and has the same arbiters' lot (ADR 0042). | ✅ |
| Long works | Work of more than 4 stages: the whole amount is locked at once — three stages and a continuation line; the continuation is its own deal, into which the line is moved on the contractor's `continue` fact (line move, ADR 0094). |
| Lease renewal | A new lease agreement starting at the end of the previous term; the price is the current one (ADR 0042). | ✅ |
| Rental extension | Renting a vehicle beyond the booking by a joint fact of the parties, within the limits from the quote; the extra days are paid from the deposit (ADR 0043). | ✅ |
| Post-return fine | An authority's fine for the rental period that reached the owner after the return: the network holds the document's digest, the renter checks it and accepts or disputes it (ADR 0043). | ✅ |
| Paid waiting | Waiting for the passenger beyond the free time, charged in steps; counted by the times of the "arrived" and "boarded" facts (ADR 0044). | ✅ |
| Meter | Paying for a ride by distance: a ceiling is locked, the car names the amount at drop-off, the passenger checks it against their own track (ADR 0044). | ✅ |
| Pre-order | Ordering a taxi for a set time; the car is free until a one-shot trigger before pickup (ADR 0044). | ✅ |
| Late delivery discount | The courier's deposit, which goes to the buyer if nothing has been delivered by the promised time (ADR 0045). | ✅ |
| Tip | A voluntary transfer to the provider after the deal, to its address from the agreement, outside the payment plan (ADR 0045). | ✅ |
| Appeal of refusal | An applicant's complaint to a court about an agency's refusal; the court is a role in the application, its decision is a fact: the refusal stands or is overturned (ADR 0046). | ✅ |
| Work reference | A document from a former employer: only who, position, field and dates; issued with the worker's consent as copies to the worker's keys (ADR 0047). | ✅ |
| Customs release | A document of the destination country's customs, issued to the buyer: the duty on the invoice is paid, the goods may be shipped (ADR 0048). | ✅ |
| Invoice | A document of the seller, issued to the buyer: lines with HS codes and values; customs computes the duty from it (ADR 0048). | ✅ |
| Tax in deal | Tax withheld by the network at payout: the plan declares a payout taxable, and the recipient claims it with a proof that gives the treasury its share at the jurisdiction's rate; the amount and currency are hidden (ADR 0099). | ✅ |
| Kind of tax | A name with a rate in the network's table (ordinary, reduced, zero, wages): the sides of a deal agree which parts of a payout are of which kind, the network sees only a hash (ADR 0135). | ✅ |
| Tax back | The treasury returns the withheld tax to the seller when the money for the purchase has gone back to the buyer; it checks this against the network and the buyer's signature (ADR 0136). | ✅ |
| Secret ballot | Voting on the network: a vote from a one-time key with a person tag — one person, one vote, and nobody sees who voted how; the result comes at the deadline (ADR 0100). | ✅ |
| Roll of people | The network's list with one entry for a person, however many passports they have: ballots and reviews are counted by it (ADR 0163). | ✅ |
| Hidden votes | A secret ballot whose running result nobody sees: until the deadline the network holds only commitments, then the voters' agents reveal them (ADR 0161). | ✅ |
| Circle (of a ballot) | The people who may vote in a ballot, if not everybody: the organizer checks their passports, the network makes a list of them; who has voted is not visible (ADR 0162). | ✅ |
| Given vote | A person's right to vote in one ballot, handed to somebody else's one-time key: the receiver chooses, the owner's own vote takes its place (ADR 0166). | ✅ |
| Ballot of securities | A ballot where one unit of a security is one vote: the units are locked until its end and come back by themselves (ADR 0166). | ✅ |
| Annulment | A revocation of a document by a court of the jurisdiction the document names, not by its signer (ADR 0160). | ✅ |
| Turnover report | A signed report by a recipient of payouts for a period: the deal, line, amount and randomness of each payout note; the tax authority checks it against the network, buyers are not disclosed (ADR 0049). | ✅ |
| Audit tag | A random tag on a shielded transaction: with a person's tag keys from k authorities, obtained by warrant, that person's transactions are found without opening anyone else's copies (ADR 0051). | ✅ |
| Jurisdiction | A state on the network: its own auditors, threshold and issuers' currencies; copies of transactions made for it are opened only by its authorities (ADR 0052). | ✅ |
| Anonymous review | A review signed with the one-time key of the author's role in the deal rather than with their did: proves that they took part but does not name the author (ADR 0053). | ✅ |
| Hidden review | A review that proves a ticket from one of the closed deals with a participant without naming the deal: even the one being reviewed does not know the author (ADR 0064). | ✅ |
| Review ticket | A leaf in a participant's tree on the network, added at closing by a party to a closed deal with that participant; a hidden review is written with it, one ticket — one vote (ADR 0064). | ✅ |
| Block header | A network block with a hash in place of its transactions; the block id is the hash of the header, and a state leaf proof carries the header without the transactions (ADR 0064). | ✅ |
| Admission rules | An indexer's public rules for accepting records: limits per person by anchor, a bond (ADR 0054). | ✅ |
| Search pass | A right to search during a paid period, signed by the indexer; issued to a one-time key of the agent (ADR 0055). | ✅ |
| Network random number | A number in every block, mixed from secrets the validators committed to in advance: the contents of a block do not affect it (ADR 0121). | ✅ |
| Network beacon | The random number of the first network block not earlier than a given time: nobody knows it before that time (ADR 0056, 0121). | ✅ |
| Proof of storage | Chunks of a file chosen by the beacon of the due time, with paths to the root from the storage's receipt (ADR 0056). | ✅ |
| Storage contract | An agreement between a file's owner and a storage: for each proof date there is a separate payout, released by the `held_k` fact by that date; no proof — the money goes to the owner (ADR 0058). | ✅ |
| Trust circle | People a person has chosen themselves: the agent gives their reviews more weight; it recognizes an anonymous review by one of them from a private mark in that person's journal (ADR 0059). | ✅ |
| Person tag | A review author's tag, one per person for a given participant: one person — one vote; reviews of different participants cannot be linked (ADR 0057, the `person` circuit — ADR 0060). | ✅ |
| Move-out notice | A tenant's fact on the network; under the landlord's rules it reduces what is owed for early move-out compared with the penalty (ADR 0042). | ✅ |
| Presence | A node's live state ("free, in such-and-such an area") over a persistent connection to an indexer. Reported on change, without timers; connection closed — the node is not in search. | ✅ |
| Node | The program of an organization participant (a shop, a delivery service): keeps its journal and keys, answers requests, signs agreements. It can be an ordinary program without AI. | ✅ |
| Identity | A participant's cryptographic identifier: did:accord — the hash of its key set (ADR 0019). | ✅ |
| Key set | A participant's public keys: for signing (classical and post-quantum, plus a hash-based signature for root ones) and for encryption, together with the hash of the next set. Each key is named by its algorithm (ADR 0019). | ✅ |
| Hybrid signature | A signature with all keys of a set at once; valid only if all of them verify. As long as at least one algorithm holds, it cannot be forged (ADR 0019). | ✅ |
| Root key set | A key set with an SLH-DSA hash-based signature, for those whose keys live for decades: accreditors, issuers (ADR 0019). | ✅ |
| Key rotation | A participant's move to a key set announced in advance in `next`; the rotation record is signed by a one-time hash key from the next-key secret. The did, passport, journal and wallet stay (ADR 0022, 0115). | ✅ |
| Next-key secret | A random secret made in advance: it gives the next key set and the one-time key that signs the rotation; kept apart from the key file, preferably off the machine, and destroyed after the rotation (ADR 0115). | ✅ |
| Key history | The head of the first set (its hash is the did) and all rotation records in order; every signature carries it. It does not branch: the branch recorded by the network is the right one (ADR 0115). | ✅ |
| Declared leak | The owner's mark in a rotation that the former secrets may be stolen: signatures by the former sets count only if their time was established by someone else (ADR 0115). | ✅ |
| Auditor | An authority of a jurisdiction (a court, a tax authority, a central bank) with a share of every audit copy; discloses its share only by warrant and records the disclosure in its journal (ADR 0023). | ✅ |
| Audit copy | The contents of a shielded transaction (who, to whom, how much) that only k auditors together can open; without it the network does not accept the transaction (ADR 0023). | ✅ |
| Warrant | A decision signed by a court to open specific transactions: what, why, whom to give the shares to, until when (ADR 0023); or to delete files and records at a storage and an indexer (ADR 0061, 0062); or to order a participant to act on an object (`order`, ADR 0083). | ✅ |
| Record | A signed unit of data published by a participant. | ✅ |
| Journal (log) | An ordered chain of one participant's records. Kept by its owner. | ✅ |
| Fork | Two different signed records by one author at the same place in the journal (the same `seq`): the author shows different participants a different history. The pair of records is the proof, and anyone can check it; an indexer returns the proof instead of the author's records. | ✅ |
| Private record | A journal record with `visibility` `private` or `{ to }`: its contents are only for the author and the addressees (not to be confused with a note, the shielded record of money). | ✅ |
| Record header | What the author signs: the place in the journal, the time, whether the record is public, the hash of the contents (ADR 0116). | ✅ |
| Redacted record | The signed header of a record in place of the record itself: shown to those who may not read it; the chain can still be verified (ADR 0029, 0116). | ✅ |
| Storage | An organization that, under a contract, holds and serves files and a mirror of the journal on a participant's behalf; it need not be trusted — everything is checked by signature and digest (spec 13). | ✅ |
| Journal mirror | A copy of a participant's journal at a storage: served when the author is offline or there are many readers; private records are served as redacted ones (spec 13). | ✅ |
| Blob id | The SHA-256 of a file's contents: its address in any storage and cache; the recipient checks the bytes against the digest (spec 13). | ✅ |
| Registration | A participant tells an indexer about itself and passes it its public records. One can register with several indexers. | ✅ |
| Role | A party's function in an agreement (for example, buyer, seller, carrier). One participant can perform several roles. | ✅ |
| Offer | A record with the terms of a deal, signed by one party. | ✅ |
| Acceptance | A party's signed record that accepts a specific offer. | ✅ |
| Agreement | An offer accepted by all parties. Can be multilateral. | ✅ |
| Fulfillment attestation | A signed statement that an obligation, or a part of it, has been fulfilled. | ✅ |
| Stage | A part of the work with its own payout in the payment plan: delivered by the contractor's fact, accepted by the client or by the client's silence within the term; an undelivered stage is cancelled when the work is stopped or overdue (spec 05 §Stages, ADR 0036). | ✅ |
| Preliminary agreement | An agreement of a sphere with all the terms and deferred payment: earnest money at once, the rest by the deadline; whoever backs out loses the earnest money (spec 05 §Earnest money, ADR 0079). | ✅ |
| Earnest money | A payer's line that counts toward the price. If the payer backs out or does not pay the rest by the deadline, the earnest money goes to the recipient; if the recipient backs out, the payer gets the earnest money back plus the counter-earnest (ADR 0079). | ✅ |
| Counter-earnest | A deposit by the recipient of the earnest money, of the same amount: if the recipient backs out, it goes to the payer — "double" is enforced by the network (ADR 0079). | ✅ |
| Auction | A sale to whoever offers more: sealed bids with a bid deposit, reveal after closing, a signed result (`auction/v0`, ADR 0084). | ✅ |
| Tender | A reverse auction: a client announces what is needed with a price ceiling, suppliers or contractors submit sealed bids; the lowest price wins, or the most points (`auction/v0`, `reverse`, ADR 0084, 0167). | ✅ |
| Points | The rule of choice in a tender: weights of the price and of the promises announced in advance; everybody counts the same number (`score`, ADR 0167). | ✅ |
| Award | The published result of a public tender: all bids, who made them, the refusals and the winners, signed by the buyer (ADR 0167). | ✅ |
| Standstill | The time after the result of a public tender when no contract is concluded, so that a refusal can be disputed (ADR 0167). | ✅ |
| Owner mark | A hidden mark of a person who owns an organization, put into its passport by the registry: the same in all their organizations, and it does not tell who it is (`owners`, ADR 0168). | ✅ |
| Commission | Judges of a tender: they value proposals without names and prices, before the bids are revealed (`judges`, ADR 0168). | ✅ |
| Tender control | An agent of an enterprise with a vote in its purse: above the threshold it lets money go only to the winner of an open tender (ADR 0168). | ✅ |
| Joint purchase | One tender of several buyers who have signed the same lot; each has its own contract (`buyers`, ADR 0168). | ✅ |
| Deal client | The side that proposes an agreement and pays: quotes, collecting acceptances, payment and facts on the network; shared by the agent and the node (ADR 0086). | ✅ |
| Bid commitment | A hash of the lot, the amount and a random salt in an auction participant's deal: nobody sees the bid before the reveal (ADR 0084). | ✅ |
| Auction reserve | The next bids in order, whose deposit is held until the winner completes the purchase: if the purchase falls through, the lot is offered to the next bidder at their own bid; taking it is voluntary, and a bidder who declines gets the deposit back (`reserve`, ADR 0084). | ✅ |
| Bid deposit | An auction participant's deposit: lost if they did not reveal their bid or won and did not complete the purchase; for the winner it counts toward the price; otherwise it is returned (ADR 0084). | ✅ |
| Auction result | A list signed by the organizer of all bids with their reveals, the winner and the price under the rule; each participant checks it themselves (ADR 0084). | ✅ |
| Recurring payment | Payment for a period on the schedule of the main agreement: a separate agreement that refers to the main one; the payer's agent pays on the due day, the recipient does not debit anything itself (spec 05 §Recurring payments, ADR 0037). | ✅ |
| Document revocation | A `document.revoke` network transaction by the signer of a document, using its status tag; the verifying party learns of it at presentation or through a subscription event (spec 09, ADR 0039). | ✅ |
| User credential | A credential for a person's device key, issued by an accredited verifier on the basis of the person's passport: with it the device signs AP2 mandates itself, and the gateway only checks them (spec 14, ADR 0069). | ✅ |
| Copy batch | One document or passport issued as copies to different one-time keys of the holder: one copy — one verifying party, so presentations cannot be linked (spec 09, ADR 0040, 0065). | ✅ |
| Settlement | Releasing money or access on fulfillment facts. | ✅ |
| Settlement mode | A way of settling that plugs into the core: escrow in the Accord ledger, later bank payment and others. | ✅ |
| Escrow | The buyer's funds, frozen when the agreement is made and released according to its terms. | ✅ |
| Channel | A way of passing messages between participants (HTTP API, WebSocket). Not to be confused with delivery of goods. | ✅ |
| Subscription | A persistent WebSocket connection over which a participant receives another participant's events (for example, new journal records) the moment they appear. | ✅ |
| Inbox | A message queue on a node for a participant who is currently offline. | 🟨 |
| Indexer receipt | A confirmation signed by the indexer that it has accepted a record. | ✅ |
| Sort key | The values of a record's fields by which a query orders the results; the indexer puts them in every row and the agent recomputes them itself. Ties are resolved by the record id (ADR 0025). | ✅ |
| Omission proof | A signed indexer response in which a matching record should by order stand inside the page but is missing, plus the receipt for its acceptance (ADR 0025). | ✅ |
| Search response | An indexer's signed response to a query: which query, when, what was found. | ✅ |
| Claim (about a participant) | A signed statement by one participant about another, tied to an agreement. | ✅ |
| Reputation | An assessment of a participant that each agent computes itself from verified reviews. | ✅ |
| Closure (closure certificate) | The closing of a deal on the Accord Network, signed by more than 2/3 of the validators: the roles' one-time keys and the outcome (refund, dispute, ruling, losing sides), without amounts. The basis for a review. | ✅ |
| Stake (guarantee deposit) | An amount locked in the ledger in favor of a recipient (for example, an arbiter's stake with an accreditor); the recipient returns it or seizes it for a violation. Confirmed by a ledger receipt. | ✅ |
| Reserve behind promises | A stake under judges that covers a share of everything its owner has promised to many people: the owner states the sum on the network, and everybody checks that their own promise is in it (ADR 0169). | ✅ |
| Statement of promises | The sum of all promises of an insurer, a bank or a fund and the root of the tree they are in; the network refuses one the reserve cannot bear (ADR 0169). | ✅ |
| Guarantee fund | A party to a deposit in a bank that pays the saver by itself if the bank has not (ADR 0171). | ✅ |
| Assessor | An independent participant whose signed document says what the damage is; the policy names it beforehand (ADR 0170). | ✅ |
| Judged stake | A stake that names its judges when it is locked: only their votes take it, after an accusation and an answer; the money goes to whoever has suffered (ADR 0165). | ✅ |
| Claim | A demand after a deal is closed: the other side does not keep what outlives the deal (a return, a warranty). It is heard by an arbiter from the first deal; an unpaid ruling is seen in the reputation (ADR 0138). | ✅ |
| Review | A record in the author's journal about a party to a closed deal: a rating of 1–5 and a text, with the closure certificate. | ✅ |
| Indexer schema | A description, signed by the indexer, of the data it accepts and searches by: fields, types, units, filters, variant axes, conditions. | ✅ |
| Meta-schema | The protocol's common language for describing indexer schemas. | ✅ |
| AOX ledger | The former name of the settlement network; now the Accord Network. The `accord-ledger` repository is the first simulator, kept as history. | ✅ |
| Validator | An accredited organization whose node takes part in the consensus of the Accord Network: proposes blocks and votes for them. Not to be confused with a participant's node. | ✅ |
| Equivocation | Two signed votes by one validator at the same consensus step for different blocks. Anyone can submit the proof; the network removes the validator role and seizes the stake. | ✅ |
| Block | A batch of Accord Network transactions with a time and the hash of the state after it. It is decided once more than 2/3 of the validators have voted for it; there is no rollback. | ✅ |
| Accord Network | The project's own blockchain (`accord-chain` in code): issuers' currencies, escrow, shielded wallets, no token and no fees; blocks are confirmed by validators (spec 12). | ✅ |
| Network time | The block time, ms: all deadlines and conditions are counted by it, not by a node's clock (spec 12). | ✅ |
| AP2 mandate | A person's signed consent under the Agent Payments Protocol: to buy this order (Checkout Mandate) and to pay for it (Payment Mandate). A closed one is for a specific order; an open one has constraints (from whom, what, how much at a time, a budget, how many times) and the key of the agent, which closes it itself. Issued and checked by the person's gateway (ADR 0033). | ✅ |
| AP2 receipt | A verifying party's signed response to a mandate: accepted, or refused with an error code; reference is the hash of the mandate (ADR 0033). | ✅ |
| State root | The digest of the network state in a block: the root of a sparse Merkle tree over the state leaves; it is used to prove a single leaf (a balance, a document use) without the rest (ADR 0031). | ✅ |
| Merkle tree | A tree of hashes: the leaves are data, the nodes are hashes of pairs, the root is at the top. Changing a leaf changes the root; the path from a leaf to the root proves the leaf. | ✅ |
| Genesis | The network's initial state: accreditors, the first validators, issuers, verifiers, parameters, auditors; its hash is part of the network's name (spec 12, ADR 0117). | ✅ |
| Transaction | A record signed by a participant for the Accord Network (a transfer, issuance, escrow…). It enters a block with a result: success or a reason for refusal. | ✅ |
| Accord currency | A digital one-to-one form of a national currency, issued by an issuer in the Accord ledger. Written with the ¤ sign: ¤THB, ¤฿17. It is one currency no matter how many issuers there are. | ✅ |
| Issuer | An accredited organization that issues an Accord currency against the national currency and redeems it back. Issuance is limited by a reserve confirmed by a verifier. | ✅ |
| Issuer account | A client's account in the national currency, kept by the issuing bank outside the network. The client pays from it at the moment of a deal (the bank issues the shortfall into the client's shielded wallet) and withdraws money from the network to it (redemption with a secret) (spec 12, ADR 0102). | ✅ |
| Issuer position | How much Accord currency an issuer has issued, minus what it has redeemed. Redeeming money issued by others creates a claim on the other issuers; it is settled by transferring the national currency between reserves, like bank clearing. | ✅ |
| Call auction | Trading in which orders to buy and sell one asset are sealed until the period closes, then all are revealed at once, and all trades of the period go at one price with the largest volume. An order cannot be front-run: nobody sees it before closing (spec 05, ADR 0092). | ✅ |
| Pooled deal | A deal whose payout (`pool`) is backed by lines moved from many deals by different payers: the recipient gets all the lines, and on a refund each payer gets their own (ADR 0094). | ✅ |
| Hidden move | A line move in which the fact names the destination by a hash, the line goes as a leaf into the note tree, and the move does not name the source deal (ADR 0095). | ✅ |
| Line move | A network transaction: a payer moves a locked line of a deal into another deal, bypassing the wallet, and only into the one named by a fact of the source deal together with the hash of its plan and keys. A party that has committed cannot take the money and fail to settle (spec 12, ADR 0094). | ✅ |
| Security | A share or bond as an asset of the Accord Network: its code is an ISIN (ISO 6166), its unit is one security. It is issued by a depository against an entry in its register; from then on it lives in shielded wallets, like money (spec 12, ADR 0091). | ✅ |
| Depository | An accredited organization that keeps the register of securities owners and issues the securities to the network. Issuance is limited by the entry on its nominee holder account, confirmed by a verifier; redemption returns the security to the register in the owner's name (spec 12, ADR 0091). | ✅ |
| Council of accreditors | The accreditors of a network, who decide by `k` votes: roles of organizations, an issuer's successor, the council itself; a change of the council waits, and a vote can be taken back (spec 12, ADR 0177). | ✅ |
| Issuer successor | An issuer that, by decision of the council of accreditors, takes over the position of a departed issuer together with its reserve; the network transfers the position only if the successor's reserve covers it (spec 12, ADR 0068). | ✅ |
| Shielded wallet | A wallet in the Accord ledger whose transfers, balances and parties are visible to nobody except the participants of a transfer; nodes check only a proof of correctness. | ✅ |
| Note | Money in a shielded wallet: amount, currency, owner. The network holds only the note's hash in the note tree; the note itself is encrypted for the owner. | ✅ |
| Light wallet | A shielded wallet that does not follow the whole network: it learns of its notes from whoever made them, takes paths by whole chunks of a tree and deals by groups, so that the node does not see which ones are its own (spec 12, ADR 0180). | ✅ |
| Slip | What the maker of a note tells its owner: the amount, the currency, the note's secret and its place in the tree. Sent sealed; it does not give the right to spend (ADR 0180). | ✅ |
| Group | Deals whose ids have the same beginning of the hash. A light wallet subscribes to groups, not to deals (ADR 0180). | ✅ |
| Nullifier | A value revealed when a note is spent. It does not show which note was spent, but a repeated nullifier means a double spend. | ✅ |
| Escrow line | One payout of a shielded escrow: a hash of the amount, currency, recipient and payer. The network marks when it can be claimed; the recipient claims it with a proof. | ✅ |
| Threshold group | A group of deals on the network: the organizer opens it with a threshold `min`, a limit `max` and a decision time, and admits deals whose plan refers to it. At the decision time the network counts the deals admitted and not refunded: at least `min` — the group has filled (`reached`), otherwise it has not (`failed`); the plans' conditions trigger by themselves (ADR 0088). For a group by amount the threshold is an amount in a currency: the organizer proves "contributions are not below the goal" from the hidden conditions of the locks, and the network does not see the amounts (ADR 0089). | ✅ |
| Common fact | A record a participant posts on the network once: a topic and whole numbers. Every deal whose plan refers to it is settled in the same block. Whom to believe is chosen by the parties in the plan; a posted fact is not corrected (ADR 0112). | ✅ |
| One-time token | A bearer mark from a batch issued blindly: the issuer recognizes it as its own and cannot tell whom it gave it to; it proves that the whole batch is made with its published key (ADR 0114). | ✅ |
| Hidden deposit condition | A hash of the minimum amount, the currency and a salt in the plan (`deposited.commit`): the deposit proof shows that the deposit meets it, while the network sees neither the amount nor the currency (ADR 0087). | ✅ |
| Deal key | The key with which a party signs the transactions of one shielded deal on the network instead of its did. | ✅ |
| One-time wallet | A shielded wallet on a new one-time key: it pays in a deal without naming the owner's did or address; the transaction limit and the audit copy are the owner's (spec 12, ADR 0066). | ✅ |
| Staff assignment | An organization's node passes to an employee's device (a courier's, a cashier's) the one-time key of its role in one deal; when the deal closes, the assignment is withdrawn (ADR 0063). | ✅ |
| Membership list | The tree of leaves of participants who have enrolled a passport for anonymous transactions; a leaf hides whose it is and stores the limit from the passport. | ✅ |
| Rate nullifier | The value `H(secret, minute, k)` in an anonymous transaction: a repeat means that the transaction limit for that minute is used up. | ✅ |
| Viewing key | A key that the owner of a shielded wallet gives to someone of their choice: that person sees the transactions but cannot spend. | ✅ |
| Declared value | An upper bound on the value of the cargo without its contents, seen by the carrier if it is liable for the cargo. | ✅ |
| Reserve attestation | A statement signed by a verifier: how much national currency the issuer holds and until when the statement is valid. The network does not let issuance through beyond it. | ✅ |
| Sphere (domain) | An area of application that plugs in on top of the core. | ✅ |
| Sphere profile (domain profile) | A description of a deal in a sphere: roles, fulfillment facts, settlement mode. Catalog data is described by indexer schemas. | ✅ |
| Core | The part of the protocol shared by all spheres. | ✅ |
| Verifier | A participant that, like a notary, checks other participants and issues them passports, possibly for a fee. Must be accredited. | ✅ |
| Passport (credential) | A statement about a participant signed by a verifier. An agent's passport means there is a real person behind the agent. An organization's passport is issued to a node: there is a real organization behind it. It has a term and can be revoked. | ✅ |
| Holder document | A record about the holder, issued by one or several parties (signatures in order, each over the previous ones), and kept and selectively presented by the holder: a prescription, a health record entry, a referral slip. Its kind and fields are set by the issuing party in its own schema; the core does not know them (ADR 0014, spec 09). | ✅ |
| Document use | A mark on the network that a document has been used for the nth time: a tag with no information about the document or the holder. The network rejects a repeat and a use before the interval has passed. The use is recorded by whoever provides the goods or service, at the moment of providing it. | ✅ |
| Transferable document | A holder document that can be passed to someone else at most N times (a ticket). Issued to a one-time key; the network knows who holds it now. Only the current holder can transfer it (ADR 0016). | ✅ |
| Holder proof | A fresh signature by whoever holds the document now (ADR 0016). At an entrance — over the turnstile's challenge on the near channel (ADR 0027), over the network — with `for` (for whom). | ✅ |
| Entry challenge | A fresh challenge from the issuing party's turnstile over the near channel: the phone answers with a holder proof for this challenge and only for this turnstile (ADR 0027). | ✅ |
| Group key | A key used to encrypt one text for many readers (channel posts); the key is sealed separately for each reader (ADR 0017). | ✅ |
| Classifieds board | An indexer (or node) with its own rules for accepting and showing listings: limits by anchor, a bond, duplicates of an object (ADR 0018). | ✅ |
| Listing | An author's record about what they sell or offer; it lives in their journal, the board keeps a copy (ADR 0018). | ✅ |
| Listing deposit | A bond to a board (bond/v0) for a listing: while it is locked, the listing is active; it is returned by itself and can be lost only by an arbiter's decision on a complaint (ADR 0018, 0021). | ✅ |
| Bond | An author's money in a deal with a board, covering the author's records; it is returned by itself, and on a complaint and dispute the arbiter can award it to the board (ADR 0021). | ✅ |
| Complaint | A message to a board about a record covered by a bond: what is wrong, and the evidence; the dispute with the arbiter is opened by the board with its own deposit (ADR 0021). | ✅ |
| Haggling | The buyer's price in a quote request and the seller's reply by quote: accepted, a counter-price or a final price; the seller decides how to haggle (in the example — a threshold the person sets for their AI, ADR 0018). | ✅ |
| Witness bond | A bond to a board that an eyewitness may choose to post: the limit on facts is higher, and for a false fact the bond is lost by an arbiter's decision (ADR 0020, 0021). | ✅ |
| Response | A participant's record about someone else's record: a comment (and a reply — a tree), a reaction, a check with evidence. It is kept in the journal of the response's author; the core's standard schema is `accord.responses` (ADR 0020). | ✅ |
| Query subscription | A stream at an indexer: each new record matching the query arrives at the moment it is accepted (`indexer.query.watch`, ADR 0020). | ✅ |
| News source | A participant that publishes facts and stories in its journal: a newsroom, a public service, a press office (ADR 0020). | ✅ |
| Fact | A source's record: what, where, when and on what basis. From facts the agent itself puts together the news for its person (ADR 0020). | ✅ |
| Story | A source's presentation of facts: a report, an analysis or an opinion, with links to the facts (ADR 0020). | ✅ |
| Eyewitness | A person who reported a fact from the scene under their own anchor (the name is not visible); with a place and evidence (ADR 0020). | ✅ |
| Device credential | A passport of `kind: device` for a device's key (a camera, a phone); issued by an accredited verifier, usually the manufacturer (spec 09). | ✅ |
| Capture proof | A signature by a device with a passport over the hash of an image and the time and place it was taken (spec 09). | ✅ |
| Embargo | A record given to partners in advance, sealed, with a release time; at that time it is published at the source and the partners are notified (ADR 0020). | ✅ |
| News budget | A person's rule: how much per month, and at most how much per story, the agent spends on paid stories on its own; beyond that it asks (ADR 0020). | ✅ |
| Independent confirmation | A report of an event from a source with a different anchor, not a retelling of someone else's fact (ADR 0020). | ✅ |
| Object anchor | A thing's number (`scheme:number`) by which it is recognized regardless of photos and text: one thing — one card (ADR 0018). | ✅ |
| Renewal consent | A person's decision "renew the subscription until cancelled, at no more than X": the agent renews by itself at the end of a period and asks if the price goes up (ADR 0017). | ✅ |
| Health card | A patient's documents from clinics: prescriptions, visits, allergies. The format is set by the clinic in its schema; the patient's copy is kept by their agent. | ✅ |
| Insurer guarantee | An insurer's quote for a specific visit: its share and the patient's share under the policy (coverage, exclusions, remaining limit). The insurer puts its share into the deal as a deposit (ADR 0015). | ✅ |
| Insurance policy | A holder document from an insurer: what is covered, exclusions, the annual limit, the patient's share (ADR 0015). | ✅ |
| Claim (in a passport) | One piece of information in a passport ("human", "over 18", a name…). The passport contains only its hash. | ✅ |
| Selective disclosure | The holder shows only the chosen claims of a passport; the rest stay hidden. | ✅ |
| Presentation | A message from the holder to a recipient: the passport and the disclosed claims. | ✅ |
| Audience-bound credential | A temporary passport for one specific recipient, usually with personal data. | ✅ |
| Revocation log | A verifier's public journal: the numbers of revoked passports. | ✅ |
| Accreditor | An organization that keeps the register of accredited verifiers and holds their stakes. The protocol allows several; whom to trust is decided by each agent and indexer. In the concept there is one, in the role of the state. | ✅ |
| Accreditation registry | A list of verifiers with their stakes and status, signed by the accreditor. | ✅ |
| Stake | A verifier's funds in the Accord ledger, posted for accreditation. They can be seized for abuse. | ✅ |
| Arbiter | Resolves a dispute under an agreement: drawn by the network from the lot when the dispute opens. Its decision is a signed fact on which the network pays out (ADR 0122). | ✅ |
| Ruling | The arbiter's `ruling` fulfillment fact: how much to pay each role; the remainder goes to the payer. Final, unless the deal has an appeal. | ✅ |
| Appeal | A side disagrees with a ruling and pays for one more arbiter: the network draws it from the same lot, the money waits, its ruling is final (ADR 0164). | ✅ |
| Deposit | A party's money put into an open deal (for example, the arbiter's fee in a dispute). Returned unless withheld by a ruling. | ✅ |
| Settlement (amicable) | All parties have signed the same "we split it like this" — payout at once, without the arbiter. | ✅ |
| Fee bracket | A range of deal amounts with one arbiter fee. An open fee reveals only the bracket, not the amount; the bounds are no narrower than ×2 (ADR 0024). | ✅ |
| Arbiter draw | The network's choice of an arbiter from the lot, by the random number of the block after the dispute (ADR 0121, 0122). | ✅ |
| Arbiters' lot | The arbiters common to the parties whose fee is within every party's cap: named in the agreement, one of them is drawn if there is a dispute (ADR 0122). | ✅ |
| Arbiter's seat | The place of the arbiter in a payment plan while nobody holds it: a key and a payout address derived from the arbiters' quotes; it signs nothing (ADR 0122). | ✅ |
| Case | A dispute over a specific deal before an arbiter: the statement, the parties' evidence, the ruling. | ✅ |
| Insurer | A party to a deal that takes on another party's risk for a premium. The obligation is backed by its deposit in escrow; indemnity is paid on a fact from an independent party (the arbiter's ruling). | ✅ |
| Attribute set | A description of a category's attributes in an indexer schema: which exist, of what type and within what bounds, which are required. | ✅ |
| Parcel | What delivery physically carries: weight, volume, longest side, fragility, storage conditions. The shop computes it, and the carrier sets its price by it. | ✅ |
| Indemnity | A payout to the insured from the insurer's deposit when an insured event occurs. | ✅ |


## Sphere "Commerce" (commerce)

| Term | Definition |
|---|---|
| Buyer | A person's role in a deal. Acts through their agent. |
| Shop | An organization that sells goods. Its role in the agreement: seller. |
| Carrier | An organization that delivers goods. Can be separate or belong to the shop. |
| Location | A shop's warehouse or branch: address, opening hours. A shop can have several, and stock is tracked per location. |
| Shop profile | Initial data about a shop: name, warehouses, opening hours, delivery methods and so on. |
| Product | A product model independent of the shop: brand, name, category, common properties. With a barcode (GTIN/EAN) where possible. |
| Variant axis | A property by which a product is divided into variants (size, color). Set by the indexer schema. |
| Variant | A specific version of a product: size, color, volume, weight. Has its own article number (SKU) and its own barcode. |
| Listing | A shop's offer for a product: variants, the price and stock of each, the warehouse. |
| Attribute | A characteristic of a product or variant that is used in search (size, color, fat content…). |
| Sale unit | How a product is sold: by the piece, in a package with a fixed quantity, or by weight/volume. |
| Composite order | A purchase from several providers under one agreement; it takes effect when all have confirmed with the `accepted` fact; not confirmed by the deadline — everything goes back (spec 04 §Composite order, ADR 0038). |
| Delivery leg | A section of delivery performed by one service (for example, long-haul carrier → sorting center → local courier). |
| Search area | An area or point that the agent gives the indexer instead of an exact address. |
| Quote | A node's reply with the current price, stock or delivery cost, valid for a limited time. |

## Sphere "Taxi" (taxi)

| Term | Definition |
|---|---|
| Passenger | A person's role in a ride. Acts through their agent. |
| Car | A taxi node: its own did and the car's passport (license plate, permit, inspection). The owner is a driver or a fleet. A driverless car is also a car. |
| Shift | A statement signed by a driver, "I am driving this car from … to …", with their permit and medical check. The car attaches it to quotes. |
| Taxi indexer | An indexer that keeps the cars' presence and forwards ride requests to nearby cars, and their replies to the passenger. |
| Ride request | A passenger's request: approximate pickup and destination points, the route, the price mode (tariff or haggling). |
| Pickup ETA | The time until the car arrives, promised in the quote; an obligation with a penalty. |
| No-show | The car arrived on time, the arrival is not disputed, and the passenger did not come out during the free waiting time. |

## Sphere "Rental" (rental)

| Term | Definition |
|---|---|
| Renter | A person's role in a rental. Acts through their agent. |
| Owner | The node of a rental company or a private individual: rents out its own vehicles. |
| Rental vehicle | A scooter, motorcycle or car with its own passport (`vehicle`) for its own key; the `keeper` is the owner. |
| Handover act, return act | Photos, mileage, fuel (at return — the charge and the surcharge); the act's hash is in the fact, and the other party's meeting proof covers it. |
| Damage claim | The owner's statement of damage within a set time after the return; from there the arbiter decides. |
| No return | By the return deadline there is no confirmed return and no dispute: the deposit and the payment go to the owner. |

## Sphere "Contract work" (works)

| Term | Definition |
|---|---|
| Client | The role of the one who orders and pays for the work. A person through an agent, or an organization. |
| Contractor | A tradesperson, a crew, a studio or a remote contractor: a node that takes on work in stages. |
| Estimate | The stages of the work with the price and term of each, in the contractor's quote; the prices are sealed for the client and the contractor. |
| Stage act | What was done in the stage: a description, hashes of photos and result files; the act's hash is in the delivery and acceptance facts. |
| Permit | A claim in the contractor's passport without which work of this kind may not be done (electrical, gas). |
| On-site handover | A stage that the contractor delivers only when meeting the client: a meeting proof over the near channel, over the act's hash; the meeting is both delivery and acceptance, and silence does not count as acceptance (ADR 0076). |
| Stop | A fact by either party: undelivered stages are cancelled and the money for them returns to the client; delivered ones are paid. |

## Sphere "Home rental" (lease)

| Term | Definition |
|---|---|
| Tenant | The role of a person who rents a home. Acts through their agent. |
| Landlord | A private individual or an agency: a node that rents out homes by the month. |
| Check-in act, move-out act | Photos, meters, keys; the move-out act also has debt and damage. The tenant's meeting proof covers the act's hash. |
| Abandoned lease | The term is over, there is no move-out act and no dispute: the deposit goes to the landlord. |

## Sphere "Hotels" (stay)

| Term | Definition |
|---|---|
| Guest | A person who books a stay by the night. Acts through their agent. |
| Host | A hotel, a guesthouse or a private individual: a node that receives guests by the night. |
| Room type | A kind of room in the catalog: capacity, beds, area, photos, the price per night "from". |
| Cancellation rules | Steps `{ until, refund_bp }` in the quote: until what time what share is refunded. Enforced by the payment plan, not by a promise. |
| No-show | The guest did not check in by the end of the arrival day, with no cancellation and no dispute: the host gets what a late cancellation would not have refunded. |
| Walk | The host's `walked` fact: it cannot accommodate the guest. The guest gets everything back plus compensation from the host bond. |
| Host bond | The host's deposit in a booking, at least one night: it pays the guest's compensation for being refused accommodation. |
| Digital key | The guest's `stay.key` document: the room and the term, with the access data sealed for their device; revoked at check-out. |

## Sphere "Food delivery" (food)

| Term | Definition |
|---|---|
| Kitchen | A restaurant, a café or a dark kitchen: a node that prepares a part of a composite order. |
| Courier | Picks up the bags from the kitchens and hands them to the buyer. |
| Bag | One kitchen's part of an order, with a seal; the bag's hash is in the "picked up" and "handed over" facts. |
| Food license | The `food_license` claim in a kitchen's passport; without it the buyer's agent does not order. |

## Sphere "Government services" (gov)

| Term | Definition |
|---|---|
| Applicant | A person who asks for a certificate, an extract or a permit. Acts through their agent. |
| Agency | A state organization with the `agency` claim in its passport; issues and revokes documents. |
| State fee | The statutory payment for a service; held in escrow until the document is issued, and returned if it is not issued by the deadline. |
| Statutory term | The deadline by which the agency must issue the document or refuse; a delay stays on the network. |
| Supporting document | A document of another agency on the basis of which this one was issued; if it is revoked, this one is revoked too. |

## Sphere "Hiring" (hire)

| Term | Definition |
|---|---|
| Candidate | A person who applies for a vacancy; until hired, only by the application's one-time key. |
| Employer | An organization that publishes vacancies, checks applications and makes the contract. |
| Application | Copies of the necessary documents, only the required fields, and holder proofs, from a one-time key. |
| Shortlist | Applications that passed the check; the employer makes an offer only to their authors. |
| Application link | A signature of the application key over the person's did: the employer learns who applied only when hiring. |
| Job board | A job indexer that also keeps cards of candidates and passes invitations. |
| Candidate card | What a person says about themselves when looking for work: anonymous, signed by a one-time key, possibly with genuine documents. |
| Invitation | An employer's message to a card about its open vacancy, sealed for the card. |

## Sphere "Transfer of title" (property)

| Term | Definition |
|---|---|
| Title document | The `property.title` document held by the owner and signed by the title registry: the object, kind, description, owner. One for all spheres: it shows the right to sell, rent out and receive guests. |
| Title registry | An organization with the `title_registry` claim in its passport: records the owners of homes, land, cars and boats; only its signature confirms title. In a transfer-of-title deal it is a role. |
| Registry statement | A fresh signed reply from the registry: the document in force, the owner's key (without a name), encumbrances, the time. |
| Encumbrance | A pledge (at the lender's request) or an arrest (by court warrant); with it the registry does not register a transfer, except for a pledge that is paid off from the price (ADR 0080). |
| Lender | A bank to which the thing is pledged for a loan; in the deal it is the `lender` role (ADR 0080). |
| Purchase credit | A part of the price that the buyer's bank (the `creditor` role) puts in as a deposit on the line to the seller; the registry records the bank's pledge in the same registration (ADR 0081). |
| Repayment schedule | Portions of the debt and payments with interest in the bank's quote; counted from the registration fact; each payment is a separate agreement, and the money goes to the bank at once (ADR 0082). |
| Foreclosure | An encumbrance by court warrant: the lender sells the thing itself; from the price the debt goes to the lender and the remainder to the former owner (ADR 0083). |
| Seller installments | A part of the price owed to the seller, secured by a pledge of the thing: the first payment at once, the rest on a schedule; the seller's pledge is recorded by the same registration (ADR 0085). |
| Pledge payoff | A line of the price that goes to the bank for the amount of the debt; it is paid on the registration fact, and by the same action the registry removes the pledge (ADR 0080). |
| Transfer registration | The registry's `registered` fact with the hash of the new document: the old one is revoked, the buyer has the new one. Opens the payouts. |
| Registration refusal | The registry's `refused` fact: everything goes back to the buyer. |
| Handover act | The object, keys, documents, condition, photos; the buyer's meeting covers its hash (on-site handover). |

## Sphere "Telecom" (telecom)

| Term | Definition |
|---|---|
| Subscriber | A person who uses mobile service or home internet. Acts through their agent. |
| Operator | A mobile operator or an internet provider: a node that provides service under a plan. |
| Plan | The fee for a period, speed and priority, a guarantee; optionally fair use and data packages with an overage cap. Without packages the volume is unlimited. |
| Probe | A node in the operator's network to which the subscriber's device measures speed; it signs what it saw itself. |
| Two-sided measurement | A speed measurement signed by the operator's probe and the subscriber's device; the lower of the two speeds counts. |
| Emergency service | An organization with the `agency: emergency` claim; the operator lets calls to it through from any device without a contract or payment. |
| Cell note | The operator's signature under the area and time of an emergency call: the service knows the place from the network, not from the caller's words. |
| Fair use | A speed reduction after N GB in a period; the operator may reduce the speed only on the basis of usage records. |
| Overage cap | How much usage beyond the package the subscriber has allowed in a period; 0 means prepaid, and above the cap the service stops. |
| Usage record | A portion of usage signed by the operator, in a hash chain; without recipients, addresses or location. |
| Usage acknowledgement | The signature of the subscriber's agent under a usage record if it matches the device's counter within the tolerance; otherwise an objection with its own number. |
| Guarantee | The minimum speed, the allowed hours without it per period and the compensation for each hour beyond them, set in the plan. |
| Hour without guarantee | An hour with an acknowledged outage or with a measurement below the guaranteed speed; beyond the allowed hours — compensation. |
| Outage | Time without service in an operator's area; if acknowledged by the operator — compensation as a line in the quote, if not — device measurements and the arbiter. |
| eSIM profile | The subscriber's `telecom.sim` document: the activation data is sealed for their device. There is no plastic SIM card in this sphere; a device can have several profiles from different operators. |

## Sphere "Securities" (stocks)

| Term | Definition |
|---|---|
| Venue | An organization licensed to run trading (`venue_license`): accepts sealed orders with coverage, matches them on a schedule, signs the result. Holds neither money nor securities. |
| Market period | Accepting orders for one security until an announced close; all fills of the period are at one price. |
| Settlement deal | A "delivery versus payment" deal for one fill: the buyer locks the money for the seller, the seller deposits the securities with a hidden condition. Each party derives its id and salt from the result itself. |

## Sphere "Currency exchange" (exchange)

| Term | Definition |
|---|---|
| Exchanger | An organization with an exchange license (`fx_license` in its passport from the registry): exchanges one Accord currency for another at its own rate. |
| Currency pair | What the exchanger gives for what: the client's currency, the exchanger's currency, amount limits. The catalog has pairs without a rate; the rate is only in the quote. |
| Exchange rate | How many units of the exchanger's currency per unit of the client's currency, in millionths (`rate_e6`); the exchanger's entire fee is in the rate. |

## Sphere "Group tours" (tours)

| Term | Definition |
|---|---|
| Guide | An organization (a guide, a tour agency) that runs an excursion or tour for a group: opens a threshold group for each tour and admits paid seats. |
| Trip | An excursion or tour in the catalog: the meeting point, start, duration, price per seat, group thresholds and the decision time, which is before the start. |
| Check-in | A meeting of the guide with the tourist at the meeting point over the near channel: on it the payment for the seat goes to the guide. |

## Sphere "Fundraising" (fund)

| Term | Definition |
|---|---|
| Campaign | An "all or nothing" fundraiser: a goal (amount and currency), the minimum contribution, the decision time. If the goal is reached by then, the money goes to the organizer; if not, everyone gets theirs back. |
| Campaign organizer | An organization that announces a campaign, opens a network group by amount for it and admits contributions. |
| Pledge | A participant's deal with the organizer (a contribution): the amount is locked with a hidden condition; the organizer knows the amount and the salt and uses them to prove that the goal has been reached. |
| Post-campaign award | A campaign mode: if the goal is reached, the organizer names an executor by the deadline and the contributions are moved directly into agreements with the executor (line move); the organizer accepts the work, but the money does not come to the organizer; if no executor is named, everyone gets theirs back. |
| Award executor | An organization with a passport to which the organizer has given the award: receives the money from the contribution agreements once the organizer has accepted the work. |

## Sphere "Repairs" (repair)

| Term | Definition |
|---|---|
| Workshop | An organization or private individual that takes someone else's item for repair or cleaning and answers for it with a deposit. |
| Declared value | The amount named by the client and locked by the workshop before the item is handed over: if the item is not returned by the deadline, it goes to the client. |
| Price limit | The highest price of the work, locked by the client in advance; the estimate after inspection cannot be higher. |
| Estimate | After inspection: what to do, the price and the term; its digest is on the network. Without the client's consent, only the inspection fee is paid. |

## Sphere "Parking" (parking)

| Term | Definition |
|---|---|
| Gate mark | The time of entry or exit, and at exit also the bill; signed by both parties through a meeting. |
| Stay cap | The fee for the whole permitted term under the tariff: this is how much the driver locks, and the excess is returned at exit. |

## Sphere "Travel" (travel)

| Term | Definition |
|---|---|
| Station | An airport, a railway or a coach station: posts when a trip left and arrived. Not a party to the deals. |
| Station call | A trip at a station by the timetable: its departure or its arrival. |
| Compensation step | An amount the carrier deposits in advance for arriving this many minutes late; a cancelled trip pays all the steps. |
| Connection | The next leg depends on the arrival of the previous one: too late — the fare of the next leg comes back. |

## Sphere "Parcels" (parcel)

| Term | Definition |
|---|---|
| Leg | One holder of a parcel on its way: a courier, a sorting line, a parcel locker. Answers for the parcel from taking it to handing it on. |
| Hand-over act | The seal, the weight and visible defects at a hand-over: drawn up by the giver, checked and signed by the taker. |
| Parcel locker | A device with its own key that holds parcels: a leg like the others. |

## Sphere "City transport" (transit)

| Term | Definition |
|---|---|
| City network | Issues the tokens of the day, marks used ones for all operators, bills the passenger and shares the money. |
| Operator | A metro or a bus company: its gates take a token per ride and do not know the passenger. |
| Daily maximum | The most a passenger pays per day, however many rides and whichever operators. |

## Sphere "Wages" (payroll)

| Term | Definition |
|---|---|
| Pay period | A month or another span the pay is counted for: its own deal under the contract, locked at the start. |
| Payday | The end of the period: the network releases the pay by its clock. |
| Pay in shares | A part of the pay the worker chose to take in shares, at the price of a signed auction result. |
| Severance | What the employer adds to the last pay if it was the one who ended the work. |

## Sphere "State payments" (benefits)

| Term | Definition |
|---|---|
| Program | What the state pays, to whom and how often: the unit (a currency or a security), the amount, the period, the document that gives the right. |
| Public total | A record of the agency after a period: how many payments and how much, without people. |

## Sphere "Booking a master" (appointment)

| Term | Definition |
|---|---|
| Free time | A start at which the whole visit fits into the shift of a master who does all the services. |
| Move | A new booking in place of the old one: once the new one is secured, both sides release the old and its money goes back. |

## Sphere "Utilities" (utility)

| Term | Definition |
|---|---|
| Utility supplier | An organization that supplies electricity, water, gas or heat to a metering point at the regulator's tariff. |
| Metering point | The place where the resource is supplied and the meter is installed; one contract per point. |
| Utility meter | A device with its own key: counts consumption as a running total and signs the reading itself. Neither the supplier nor the subscriber measures the number. |
| Meter reading | A consumption total signed by the meter, with a number and a time. |
| Meter verification | A laboratory's document (the `metrology_lab` claim) for a meter: its key, resource, metering point; the document's term is the term of the verification. After it, readings are not trusted. |
| Regulated tariff | A regulator's document (the `tariff_regulator` claim) for a supplier: the unit price, the fee per period, the norm, the resource and the zone. The supplier cannot charge more: the subscriber's agent pays only by it. |
| Consumption norm | How many units per period are counted when a reading cannot be trusted: the verification has expired, or there is no starting reading yet after a gap in verification. |
