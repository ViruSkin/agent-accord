# 0171. Savings and a guarantee fund

- Status: accepted
- Date: 2026-12-31
- Extends: [0169](0169-reserve-behind-promises.md), [0101](0101-domain-credit.md)

## Context
A person puts money in a bank for a term. The bank works with it, so it cannot lie locked. The person has to know that the bank can return it, and what happens if it does not.

## Decision
1. **One deal of three**: the saver, the bank and a guarantee fund. All three sign it, and the network knows what each of them has to put in.
2. **The bank and the fund both have a reserve**, and both state this deposit in it before the bank gets the money.
3. **The money comes back by itself**: at the term with interest, or earlier with a lower one, whenever the person wants.
4. **The bank is late — the fund pays by itself.** Nobody files an application and nobody has to prove anything: the network shows that the money has not come.
5. **Then the fund has suffered**, and the loss is taken from the bank's reserve through the regulator.
6. No arbiter: there is nothing to argue about.

## Consequences
- The fund pays up to its limit for each deposit; the agent warns if it is less than the whole sum.
- The fund sees all deposits it guarantees; the network sees neither the people nor the sums.

## Rejected
- The fund outside the deal, as an insurer to turn to afterwards: that is an application, documents and weeks.
- A deposit locked on the network: it would be safe and would earn nothing.

## Deferred
- Topping up, interest paid monthly, one limit for all deposits of a person in a bank, a deposit passed to another bank.
