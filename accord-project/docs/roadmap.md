# Roadmap

> **The current stage is a concept.** We are building a working model, not a product: our own network, `accord-chain`, runs
> locally and in tests, and there is no real money. There are no releases: formats and the specification change without
> compatibility layers.

Statuses: ⬜ not started · 🟨 in progress · ✅ done · ⏸ waiting on something external (a standard, a technology)

## Stage 0 — Preparation ✅
- ✅ Structure of the repositories and documentation (ADR 0001), licenses (ADR 0028)
- ✅ Terms — [glossary.md](glossary.md); a new term goes there first
- ✅ Channel: HTTP API and WebSocket (ADR 0003)
- ✅ Stack: TypeScript + Bun; post-quantum hybrid keys Ed25519 + ML-DSA-87, X25519 + ML-KEM-1024 (ADR 0007, 0019)

## Stage 1 — Protocol core ✅
- ✅ Passports, accreditations, reviews, selective disclosure, unlinkable passport copies (ADR 0006, 0065)
- ✅ Identity: key rotation to a pre-announced set, signed by a one-time hash key (ADR 0022, 0115), employee keys for a single deal (ADR 0063)
- ✅ Power of attorney: a deal on someone else's behalf — by consent or by law, within spheres and roles, revocation on the network (ADR 0096); the principal's allowance — spending within an amount held by the network (ADR 0097); a representative on any side, including in the acceptance (ADR 0098); in the gateway for AI — with confirmation by the person
- ✅ Records and the journal, private records in responses, journal mirrors (ADR 0029, 0073)
- ✅ Quote, offer, agreement; the deal client in the core (ADR 0086); moving a deal to a new profile version (ADR 0050)
- ✅ Fulfillment facts and the payment plan: stages, recurring payments, earnest money, meeting (including offline) (ADR 0036, 0037, 0079, 0090)
- ✅ Indexer: participants' schemas, verifiable result order, admission rules, search subscription (ADR 0005, 0025, 0054, 0055)
- ✅ Storage: files by digest, storage contract and proof of storage, deletion by warrant (ADR 0032, 0056, 0058, 0061, 0072)

## Stage 2 — Network and money ✅
- ✅ Our own network, `accord-chain`: node consensus by Tendermint, no fees, a per-passport transaction limit (ADR 0009, 0010)
- ✅ Issuers' currencies, reserves, an issuer's successor (ADR 0068)
- ✅ State root — a sparse Merkle tree; validator equivocation (ADR 0031, 0034)
- ✅ Shielded wallets and shielded escrow on zero-knowledge proofs
- ✅ Audit by warrant, several jurisdictions, audit tags, turnover report (ADR 0023, 0049, 0051, 0052)
- ✅ Payment from an account with an issuer: issuing the shortfall at the moment of locking, withdrawing a payout to the account (ADR 0102)
- ✅ Returns and claims through the person's AI: the person confirms, the money comes back to whoever paid (ADR 0139)
- ✅ Claims at an organization's node: news at once, a reminder before the deadline, an answer with a deposit from the command line (ADR 0140)
- ✅ Claims against a person who sells or rents out: their gateway tells them, the AI explains, the person confirms the answer and the deposit (ADR 0141)
- ✅ Whoever moves tells the arbiters of their deals the new address: a claim finds them there (ADR 0142)
- ✅ After a move the listings of a person show the new address: the gateway tells the indexers at every start (ADR 0143)
- ✅ A return reaches a shop that has moved: the buyer learns its address from the arbiter of the deal (ADR 0144)
- ✅ The time for an answer to a claim runs from when it has arrived, within a limit (ADR 0145)
- ✅ An arbiter that has moved is found by the journal of its accreditor (ADR 0146)
- ✅ A purchase paid from somebody else's allowance can be returned and complained about: the money goes to whoever paid (ADR 0147)
- ✅ Whoever has given an allowance is told what was bought with it, and can return it or complain without the representative (ADR 0148)
- ✅ What a common device has bought from a joint purse is returned to the purse (ADR 0149)
- ✅ All members see what a common device has bought; any of those who decide in the purse returns it or complains (ADR 0150)
- ✅ The arbiter's fee for a claim about a common purchase can be paid from the joint purse (ADR 0151)
- ✅ The principal can cancel, confirm or dispute an open order made for them, without the representative (ADR 0152)
- ✅ Whoever acts in a deal finds a side that has moved: through the arbiters, then through an indexer; the next payment and a subscription go to the new address (ADR 0153)
- ✅ Members of a joint purse act in an open order of a common device (ADR 0154)
- ✅ In a dispute a party shows the arbiter sealed parts of the deal (ADR 0155)
- ✅ In a dispute each side has time to answer before the ruling (ADR 0156)
- ✅ Arbiters are found through an indexer: tariff, spheres, languages; only those accredited by the person's accreditors are taken (ADR 0157)
- ✅ A dispute about a food order: wrong, missing or spoiled (ADR 0158)
- ✅ Return by courier at the shop's expense; exchange for another size or colour (ADR 0159)
- ✅ A court annuls a document of its jurisdiction (ADR 0160)
- ✅ Claims after a deal is closed: the arbiters of the deal hear them, a ruling that is not paid is seen in the reputation (ADR 0138)
- ✅ Tax in the deal: jurisdiction rates on the network, withholding at payout by proof, the tax goes to the treasury (ADR 0099), sealed for it by the proof itself (ADR 0134); several kinds with their own rates in one payout, hidden from the network (ADR 0135); the tax of a returned purchase comes back to the seller (ADR 0136)
- ✅ Secret ballot: one person — one vote, a vote cannot be linked to a person, the result comes at the deadline (ADR 0100)
- ✅ Votes hidden until the deadline (ADR 0161); a ballot for a circle of people (ADR 0162)
- ✅ One person — one vote, however many passports they have (ADR 0163)
- ✅ An arbiter's ruling can be appealed: the money waits, another arbiter is drawn (ADR 0164)
- ✅ The stake of an arbiter or a verifier is taken by judges named in advance, the money goes to whoever has suffered (ADR 0165)
- ✅ A vote can be given to somebody else; votes by shares (ADR 0166)
- ✅ Purchases between enterprises and public procurement: a tender with requirements and points, several winners, a sample, batches (ADR 0167)
- ✅ Rules of tenders: large money only to winners, one owner — one competitor, questions, low prices, experience, items, a commission, changes by an index, subcontractors, joint purchases (ADR 0168)
- ✅ Groups with a threshold: by count and by amount, amounts are hidden (ADR 0088, 0089)
- ✅ Securities: a depository, call auction (ADR 0091, 0092)
- ✅ Line move between deals, pooled deal, hidden move (ADR 0094, 0095)
- ✅ A party to a deal survives a restart: open deals, outcomes of deals closed without it, refund at the deadline

## Stage 3 — Trust ✅
- ✅ Arbiter: a role in the agreement, a case, a decision by fact, a tariff by buckets (ADR 0024)
- ✅ Insurer: coverage as a deposit in the deal (ADR 0008)
- ✅ A bond to a board, with complaints through an arbiter (ADR 0021)
- ✅ Reputation: reviews based on a network certificate, one person's vote, trust circle, anonymous and hidden reviews (ADR 0053, 0057, 0059, 0064)
- ✅ Blind reputation anchor (OPRF, ADR 0067)

## Stage 4 — Any AI agent ✅
- ✅ Introduction by link (`/.well-known/accord.json`), the `/accord.md` instructions
- ✅ The `accord-gateway` gateway: MCP, A2A, money and words confirmed by the person
- ✅ AP2: payment by mandates, mandates from a user credential, binding to A2A (ADR 0033, 0069, 0074)

## Stage 5 — Example spheres ✅
All spheres are examples on top of the core: the profile is in `accord-protocol/spec/domains/`, the participants in the
repositories' `examples/`, the end-to-end scenarios in `accord-e2e`. The list is in [domains.md](domains.md).

## Stage 6 — Open source and demonstration 🟨
- ✅ The code, specification and documentation are open: [github.com/ViruSkin/agent-accord](https://github.com/ViruSkin/agent-accord)
- ✅ A demonstration world on the Accord Network: commerce and delivery, payment from a bank account; an observer
- ✅ The [agentaccord.org](https://agentaccord.org) website
- ✅ The code has been renamed from the working name AOX to Accord (ADR 0104)
- ✅ Device agents: appliances, vehicles and bots search, agree and pay by themselves for their owner, even while the owner is offline: goods, food, films and music, repairs, parking; a dispute on the owner's word (ADR 0110)
- ✅ A subscription comes back by itself after a break, a silent break is noticed; validators dial each other again (ADR 0111)
- ✅ Common facts: a participant outside the deals posts once, and every deal that refers to it is settled (ADR 0112)
- ✅ One-time blind tokens: the issuer recognizes its token but not whom it gave it to (ADR 0114)
- ✅ A reserve behind promises: an insurer or a bank cannot promise more than its reserve bears, and everybody checks their own promise (ADR 0169)
- 🟨 Other spheres in the demonstration world: shopping with delivery, parking, repairs, taxi, ready meals, booking a master, rental, tickets, hotels, a clinic with an insurer, parcels, trips, repairs at home, city transport, films and music, electricity, second hand, homes for months, mobile, state services, group trips, raising money, vehicles, loans, currency exchange, shares, wages, payments from the state, tenders of enterprises, jobs, a pharmacy, a common house, a family purse, news, insurance, bank deposits and a nursery are there; the rest are added one by one
- ✅ A light wallet for a phone: notes from whoever has paid, paths by whole chunks, deals by groups, an encrypted copy in a storage (ADR 0180)
- ✅ A wallet reads every note of the network once in its life, not at every start (ADR 0179)
- ✅ Nothing is downloaded from other people's servers on the first run: the parameters of the proofs are in the repository and checked (ADR 0178)
- ✅ The accreditors of the network decide by votes and can be replaced; a stolen or lost key does not take the network (ADR 0177)
- ✅ The trees of the network do not fill up: 2⁴⁸ notes instead of a million (ADR 0176)
- ✅ A checker of other people's participants: a running shop, indexer or agent in any language (ADR 0174)
- ✅ A second implementation: a shop in Python written from the specification alone; what it had to guess is now written down (ADR 0175)
- ✅ A visitor of the demonstration takes part: an agent of their own for half an hour, or their own AI through the gateway
- ✅ The demonstration world is open to everybody at [demo.agentaccord.org](https://demo.agentaccord.org): every deal through the eyes of each side or of a stranger, the blockchain in plain words
- 🟨 Independent security review of the cryptography and the network: the [package for reviewers](security-review.md) is ready
- ✅ Proofs are bound to the transaction, a validator remembers its votes after a restart (ADR 0105); a role names an amount only once (ADR 0106), the signature at a meeting covers the amounts too (ADR 0107)

## Waiting on something external ⏸
- ⏸ A post-quantum OPRF for the reputation anchor — there is no standard (`accord-protocol/spec/open-questions.md`)
- ⏸ A post-quantum proof system for the network — there is no hash-based backend for Noir
- ⏸ Radio-level distance measurement (UWB) for meetings and entry

## Deferred
- Small things a decision leaves for later are listed at the end of its ADR.
