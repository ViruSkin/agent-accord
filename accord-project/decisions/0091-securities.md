# 0091. Securities in the network: the depository and ISIN

- Status: accepted
- Date: 2026-12-16
- Extends: [0009](0009-accord-money-issuers.md) (issuers' money), [0087](0087-domain-exchange.md) (two assets in one
  deal)

## Context
A share today is an entry in a depository's register, and it can be bought only through a broker and an exchange: each
of them sees the order and holds the client's money and securities. Settlement takes a day or two, and all that time one
side has already given while the other has not; a clearing house and a broker are paid for this.

The Accord network already has everything needed to exchange one asset for another at once and privately: shielded
wallets, escrow and a deposit with a hidden condition (ADR 0087). The only thing missing is the security itself as a
network asset.

## Decision
1. **An asset code is an ISO 4217 currency or an ISIN.** An ISIN is checked by its check digit. Otherwise the network
   does not distinguish money from securities: the same shielded wallet notes, escrow lines, deposits and groups.
2. **The depository is a new accreditation role.** Only a depository issues securities, only an issuer issues money. The
   reserve of a security is the number of units in the depository's nominee account in its register, confirmed by a
   verifier; issuance does not exceed it. On redemption the security leaves the network and the depository re-registers
   it to the owner in its register.
3. **Purchase and sale use the ADR 0087 mechanism unchanged.** The buyer locks the money, the seller puts in a deposit
   of securities with a proof of the hidden condition; the network releases both payouts at once. Settlement is in the
   same block.

## Consequences
- Only the participant sees their holdings and deals: the network shows neither the security, nor the quantity, nor the
  price.
- A broker is not needed for custody: the securities are in the person's wallet. The depository sees only issuance into
  the network and redemption.
- The depository's register and the network reconcile by the same invariant as an issuer's reserve.

## Deferred
- Dividends and coupons to holders without disclosure, voting at a meeting.
- Margin, short selling, checking investor qualification.
