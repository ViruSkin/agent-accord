# 0004. Payment: escrow in Accord's own network

- Status: accepted as a direction; the network is deferred. Money and the network are refined in [0009](0009-accord-money-issuers.md)
- Date: 2026-11-23

## Context

We need a way to pay in which no side has to take another at its word. Money is
frozen when the agreement is concluded and released only on signed fulfillment
facts.

The project is currently at the **concept** stage. A real network and real money are not needed.

## Decision

1. **The ideal world is Accord's own network** (working name: the **Accord ledger**). It is
   a network designed for the protocol (money and design — ADR 0009):
   - Accord identities and wallets are the same keys (Ed25519);
   - escrow and verification of fulfillment facts are built into the network, not a third-party
     smart contract;
   - payout conditions are read directly from the signed agreement.
2. **The design of the network is deferred.** In the concept the ledger is a simple local
   simulator with the same interface: lock, pay out, refund.
3. **The real world comes later.** Bank payment will be plugged in as one more settlement mode through the same
   interface, without changing the core. *Refined in [0102](0102-pay-from-issuer-account.md): there is no separate mode
   — the issuing bank issues from the customer's account at the moment of payment and credits withdrawals to the
   account.*

## Release conditions (draft)

| Event | What happens to the funds |
|---|---|
| The buyer signed `received` | Payouts to the recipients under the agreement at once |
| The carrier signed `delivered`, the buyer is silent for N days | Automatic payout |
| The seller did not sign `handed_over` within M days | Refund to the buyer |
| The buyer objects | The funds wait for the **arbiter's** ruling (section 06); payout at once on the ruling |
| Goods sold by weight: the actual amount is less than the locked one | The difference is returned to the buyer |

## Implementation in the concept (2026-11-23)

`accord-ledger` is a simulator: accounts, escrow under a concluded agreement, payouts on facts
and deadlines. Payout conditions use the common condition language (spec 05); the plan is part of the agreement and
is signed by all parties.

## Consequences

- The signature algorithm no longer depends on an external network: **Ed25519** in the core and in the ledger.
- An arbiter is needed for disputes. Until there is one, a dispute leaves the funds frozen.

## Open questions (deferred together with the network)

- ~~Consensus, validators, fees, issuance, exchange rate to fiat~~ → ADR 0009.
- The values of N and M: common to the sphere or set in the agreement.
