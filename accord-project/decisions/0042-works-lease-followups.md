# 0042. Warranty and change orders in works; early move-out and lease renewal

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0036](0036-domain-works.md) (works), [0037](0037-domain-lease.md) (home lease)

## Context
Works and home lease were launched with the basic scenario, and ordinary things were deferred. The contractor delivered
a bathroom, and a week later the tap leaks, but they already have the money. In the course of the work something else
turned up and has to be paid for without breaking the contract. A tenant moves out early — how much do they owe? The
landlord wants to renew, but at a new price.

## Decision
1. **Warranty after delivery** is a retention: part of the last stage's price in its own line. Without a claim it goes
   to the contractor when the warranty period ends. With a claim, after the fix. If it is not fixed by the deadline, it
   goes to the client. Everything rests on the condition language, and the core does not change. The cost is one line
   out of four, so there are no more than three stages with a warranty.
2. **A change order** is a separate deal with a reference to the main one (`change_of`), with the same arbiter. Just
   like a monthly payment in a home lease: the contract is not concluded anew, and each change has its own payment.
3. **Early move-out** — the landlord's rules are in the quote (the notice period and the penalty), and the notice is a
   fact in the network. Both parties compute the debt by the same formula; if they disagree, the act is not signed and
   it goes to the arbiter.
4. **Renewal** is a new contract with `renew_of`, starting at the end of the previous one. The price changes only by a
   new contract. The changeover is a single meeting: move-out under the old one and check-in under the new one. The
   contract's plan does not change.

## Consequences
- The core did not change.
- Deferred: the client's materials, more than four stages in one lock, utility payments, several tenants,
  a guarantor.
