# 0102. Paying from an account at the issuer

- Status: accepted
- Date: 2026-12-17
- Extends: [0009](0009-accord-money-issuers.md) (issuers' money); closes item 3 of [0004](0004-payment-crypto-escrow.md)
  ("bank payment is one more settlement mode")

## Context
In ADR 0004 bank payment was deferred as a second settlement mode: there was no network then. With ADR 0009 banks became
issuers of Accord currencies: ¤ is the same national currency one to one. A separate mode in which the bank itself holds
the deal's money and pays on facts would duplicate the network's escrow. The bank would also see the amounts and parties
of every deal, which shielded escrow does not allow.

The problem bank payment was meant to solve is a different one: a person pays with ordinary money from their account and
does not keep ¤ in the wallet in advance. The recipient wants the revenue to end up in their bank account.

## Decision
1. **There is no separate settlement mode.** Settlement always goes through the network's escrow. The bank takes part as
   an issuer.
2. **An issuer account.** The bank keeps clients' accounts in the national currency itself, outside the network. The
   issuer framework (`accord-issuer`) calls debits and credits through the interface of the bank's accounting system.
3. **Paying from an account** (`issuer.fund`). A party locks a payment or puts in a deposit, and the wallet is short. It
   then asks its bank to issue the missing amount. The bank debits the amount from the account and issues exactly that
   much into the client's shielded wallet (`shield.mint`). If the issue did not go through, the bank returns the money
   to the account. Right after the issue the party locks the payment as usual.
4. **Withdrawing to an account** (`issuer.cashout`). The party redeems money at its bank privately (`shield.redeem`):
   the holder is not named in the network. It presents the redemption secret to the bank. The bank checks it against the
   `claim` from the network, credits the amount to the account and marks the payment (`redeem.paid`). If the bank has
   not seen the redemption yet, it waits for it through the subscription to its own account in the network, until a
   one-time deadline. There is no polling.
5. **A person's agent** stores its bank (`setBankAccount`) and pays from the account itself on any lock and any deposit.
   It withdraws to the account with `cashOut`. Organizations use the same client (`payFromAccount`, `cashOut`).

## Consequences
- There are no new network transactions: issue and redemption are used. A deal party in the network (`Party`) got only a
  `funding` field: what to top the wallet up with if it is short.
- What the bank sees: the client, the amount and the time of the issue or withdrawal. It does not see whom the money
  went to: the issue goes into the client's own shielded wallet. The issued amount equals the locked amount, and from
  the timing the bank may guess about a deal. The network learns nothing new from this.
- Money lives in the client's wallet for one step: the issue and the lock are two transactions in a row. If the lock did
  not go through, the ¤ stay with the client, and they can withdraw them back.
- The bank sees the usual picture of account payments, as it does today. The state sees the rest only by warrant (ADR
  0023).

## Alternatives considered
- **A "bank escrow" mode:** the bank holds the money in its accounts and pays on facts itself, like the former
  `accord-ledger`. Rejected: it duplicates the network's escrow, the bank sees all amounts and parties, and it
  introduces a transitional mode that does not exist in the target architecture.
- **Issuing straight into an escrow line in a single transaction.** Rejected. This needs a new lock proof circuit with
  money coming in. The gain is one transaction instead of two. The price is privacy: the issued amount is open (the
  network checks the reserve against it), and in a single transaction it is openly tied to the deal. Anyone would see how
  much is locked in that deal and which bank the payer has. With two transactions the issue goes into a shielded wallet,
  and the link with the lock remains only a guess from the timing.
