# 0009. Accord money: issuers' currencies in its own network without fees

- Status: accepted as a direction; in the concept the network is a simulator
- Date: 2026-11-24
- Refines: [0004](0004-payment-crypto-escrow.md) (item 1 and the open questions "fees, issuance, exchange rate")

## Context

ADR 0004 called the Accord ledger a "cryptocurrency network" and deferred the questions of issuance, fees and exchange
rate. Accord is not a cryptocurrency. It has no token of its own for speculation, and the project does not rely on other
networks or other coins. What is needed is ordinary money — baht, dollars, euros — but in a form agents can work with:
instant, with signatures and built-in escrow.

## Decision

### Accord currencies
1. An **Accord currency** is a digital form of a national currency, one to one: `¤THB`, `¤USD`,
   `¤EUR`. The `¤` sign (U+00A4, the generic currency sign) is placed before the currency code or
   symbol: `¤THB 1 250`, `¤฿17`, `¤$25`.
2. In protocol data a currency is an ISO 4217 code (`"THB"`). In a payment plan of the Accord ledger it
   always means the Accord currency. The `¤` sign is notation for texts and screens.
3. The network has no token of its own. Nor is there any other money in it besides Accord currencies.

### Issuers
4. An Accord currency is issued by an **issuer** — an organization entitled to issue electronic money
   (a bank or similar). It is an ordinary participant: an organization passport, accreditation, a stake.
5. **Issuance:** the issuer receives national currency and credits the same amount of Accord currency.
   **Redemption:** it accepts Accord currency, destroys it and pays out national currency.
   Exchange for ordinary money happens only at an issuer.
6. **One currency can have several issuers.** The Accord currency is one and the same: `¤THB` from
   different issuers are indistinguishable, and the holder does not care who issued them.
7. **The reserve is attested by a verifier.** It signs an attestation: the issuer holds
   so much national currency, valid until such a date. The network does not let the issuer
   issue more than the attested reserve minus what it has already issued. The check
   is made at the moment of issuance. When the attestation expires, a one-shot trigger
   stops issuance until there is a new attestation.
8. How much each issuer has issued and redeemed is open network data. With it anyone can check
   issuance against the reserve.
9. **Full reserve.** Behind every unit of an Accord currency lies a unit of national currency;
   the reserve is not lent out. So the issuer can always pay on redemption.
   Breaking this rule is fraud. The accreditor revokes the issuer's accreditation and seizes
   its stake; the mechanism is the same as for verifiers and arbiters (ADR 0006, section 06).
10. **Any issuer redeems, as with banks.** The holder redeems `¤THB` at any issuer of that
    currency, not only at the one that issued them. Settlements between issuers work like
    settlements between banks:
    - the network keeps a **position** for each issuer: issued minus redeemed;
    - redeeming money issued by others changes the positions at once, at the moment of the transaction: the redeemer's
      position decreases, and it gains a claim on the others;
    - issuers close mutual claims by transferring national currency between their
      reserves (on a net basis, like bank clearing);
    - the recipient confirms the transfer with a signed fact, and the network closes the claim.
11. **Currency exchange** (`¤THB` ↔ `¤USD`) is not a function of the network. It is an ordinary deal with
    a participant who exchanges currency.

### Network
12. **Accord's own network** (the Accord ledger). Only mechanisms are taken from other networks. Neither
    the networks themselves, nor their coins, nor bridges to them are used.
13. **Who confirms blocks.** Open networks have no list: a node's place is bought with
    computation or staked coins, and rewards and fees pay for it. Accord has no rewards
    or fees, so a place is given by **accreditation**. There is no central list either:
    - any accredited organization (issuer, arbiter,
      indexer, verifier) can confirm blocks;
    - the list of nodes is the accreditation registries (ADR 0006); once the accreditation is revoked, the node
      drops out;
    - anyone can read and verify the whole network, without accreditation.
14. **Consensus of listed nodes with instant finality** (BFT class): a block is
    final at once, there is no rollback. This is needed because payouts are final (section 05).
15. A wallet is an Accord key (Ed25519, ADR 0007). There are no separate keys for money.
16. **There are no fees.** No block rewards, no mining, no staking for yield.
17. **The limit does not concern amounts.** Any amount can be received and held. Only
    the **number of transactions** that the owner signs is limited: a transfer, a payment into escrow, a deposit,
    a fact. Payouts made by the network under a plan do not count. Without such a limit nothing
    prevents flooding the network with a million one-satang transfers from free keys.
    - **The limit is written in the passport** — it is set by the verifier that issues the passport.
      A key without a passport gets the minimum limit.
    - **It works as an allowance:** several transactions can be made in a row, then the allowance
      refills evenly. It is computed at the moment of a transaction; there are no timers.
    - **Person:** an allowance of 10, refilling at 10 per minute. An order from three shops at once is
      three transactions in a row, which fits.
    - **Organization:** the limit is higher and depends on its size. A shop can buy from
      a wholesaler as soon as goods run out and respond to a stream of orders.
    - The numbers are initial; they are tuned under network load.
18. **Wallets are shielded** (the mechanism is zero-knowledge proofs, as in
    Zcash shielded pools):
    - transfers, balances, amounts and parties are visible to no one except the participants in the transfer;
    - nodes verify a proof: the money exists, the amounts add up, there is no double spend;
    - **only issuance and redemption are open** — the issuers' reserve is checked against them;
    - the owner can give a **viewing key** to whomever they choose (an accountant, the
      tax office, an arbiter): the recipient sees the owner's transactions but cannot spend;
    - the per-passport limit is also verified by a proof: "I have a valid passport, and
      the limit is not exceeded" — without revealing who exactly is sending.
19. **What is written to the network:**
    - issuance and redemption (openly), issuers' positions and claims;
    - shielded transfers;
    - escrow, deposits, stakes;
    - fulfillment facts for escrow, arbiters' rulings, closure certificates.

    Catalogs, correspondence and participants' journals are not written to the network and stay with their owners.
20. Time for conditions is the network's clock. Deadlines use a one-shot trigger (section 05).
21. **Escrow in shielded wallets: the one entitled collects** (section 05):
    - the locked amount lies in the network shielded; the network knows only that the money exists and
      which signed plan it is tied to;
    - the recipient collects their own share with a proof: the plan line is theirs, the condition
      is met, the amount is no more than due; the network verifies this without seeing the amounts or the plan;
    - a share that depends on a deadline becomes available exactly at the deadline; the payer collects a refund
      in the same way;
    - it is in everyone's interest to collect their own, so the network does nothing on the participants' behalf.
22. **Each party sees only its own part of the deal** (section 04, the `commerce` profile):
    the courier sees the parcel, the address, their payout and, if liable for the cargo, the declared value,
    but not the contents or the price of the goods; the shop sees its goods and payout, but not the address or
    the delivery payment. In a dispute the parties disclose what is needed to the arbiter.

## Consequences

- The "cryptocurrency network in the spirit of Solana" in ADR 0004 is replaced by this decision. Escrow,
  payout conditions and the ledger interface do not change.
- In the simulator (`accord-ledger`) issuance is currently done by the operator (`mint`). Next it will become
  an issuer transaction with a check of the attested reserve. Fictional issuers will appear in the
  simulated world, and amounts on screens will be shown as `¤฿`. None of this is in the code
  yet.
- The settlement mode "escrow in the Accord ledger" is settlement in Accord currencies. Bank payment
  did not become a separate mode: payment from an account at the issuer is [0102](0102-pay-from-issuer-account.md).

## Open questions

- The specific zero-knowledge proof system is chosen together with the
  design of the network.

## Alternatives considered

- **Other parties' stablecoins in other networks** (USDC, USDT and the like). Rejected: the project's money would
  depend on someone else's issuer and network, and bridges would be needed.
- **A network token of our own.** Rejected: speculation and a floating rate are not needed; ordinary
  money is.
- **Fees for transactions.** Rejected: nodes are run by organizations that need the network for
  their work; the per-passport limit protects against spam.
- **One issuer per currency.** Rejected: the whole currency would rest on a single organization.
