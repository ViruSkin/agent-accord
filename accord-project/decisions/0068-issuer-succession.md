# 0068. Issuers of one currency: a single currency, a successor on exit, shortfall in plain sight

- Status: accepted
- Date: 2026-12-08
- Extends: [0009](0009-accord-money-issuers.md)

## Context
ADR 0009 made the `¤THB` of different issuers a single currency, redeemable at any issuer, with clearing of positions.
Two questions stayed open: is it really one currency, and what happens when an issuer leaves or goes bankrupt. The
network had a gap. An issuer's accreditation can be revoked, but its position (the money in circulation it is obliged to
redeem) simply remained. Other issuers redeemed it, and their claims on the departed one were never closed. The loss
silently fell on those who redeem.

## Decision
1. **One currency.** A shielded wallet note holds only the currency code. An issuer mark in the note would reveal whose
   bank the money went through, link transfers, and split money into grades with different prices. Issuer risk falls not
   on the holder but on the issuers and the regulator.
2. **Successor.** The departed issuer's position passes to another issuer together with the reserve:
   - `issuer.succession` is a decision of the network's accreditor, the same one that grants and revokes the issuer
     role;
   - `issuer.assume`: the successor confirms that it has taken over the reserve. The network moves the position only if
     the successor's verifier-confirmed reserve covers the new position;
   - this can be done in parts and to several successors.
3. **Shortfall in plain sight.** The part of the departed issuer's position nobody has assumed is visible in the
   network: that much money is in circulation without a reserve. Holders redeem as before, at any issuer.
4. **What the protocol does not decide:** who covers a shortfall beyond the issuer's stake (insurance, a guarantee fund,
   the regulator) and how banks transfer the reserve to each other (through the central bank or directly). That is the
   law of the jurisdiction. The protocol provides the mechanism and the transparency.

## Consequences
- An issuer leaving is an ordinary procedure. A bankruptcy with a segregated reserve passes without loss to holders: the
  reserve goes to the successor, the money in wallets does not change.
- A shortfall arises only from fraud. Everyone sees it at once: seizure of the stake (ADR 0006) and what follows are a
  matter of law.
- A `succession` leaf appeared in the state root.
- The network's accreditor got one more power. This is the same trust as before: it already grants and revokes the
  issuer role. The transfer still requires the successor's consent and a confirmed reserve.

## Alternatives considered
- **Different currencies per issuer** (`¤THB@bank`) reveal the path of money in shielded wallets and fragment liquidity.
  Rejected.
- **Write the shortfall off across all holders proportionally** — holders are not visible in shielded wallets, and a
  share could be taken only on every spend. This is complicated, and money would become unequal. Rejected.
- **Move the position without the successor's consent** — an obligation without a reserve. Rejected.
