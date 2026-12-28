# 0094. Moving a line: money from one deal to another, bypassing the wallet

- Status: accepted
- Date: 2026-12-16
- Amended: 2026-12-16 — pooled deal: lines of many payers into one (item 5)
- Extends: [0009](0009-accord-money-issuers.md) (shielded escrow), [0087](0087-domain-exchange.md) (hidden deposit
  condition)

## Context
The recipient of a line is set when it is locked. If it becomes known only later whom to pay (matching orders,
distribution by a result), the money has to be returned to the wallet and locked again. In that window the obligated
party can take it and not settle: earnest money makes a failure expensive but not impossible. Proving that the money was
there is not enough: it must be held until settlement.

## Decision
1. **A plan's payout allows a move** after a fact by a named role: `move: { fact, by }`.
2. **The fact names where to**: the destination deal and the hash of its plan and keys. The payer cannot take the money
   into a deal of their own: the plan is different, so the hash will not match.
3. **The new `move` circuit** proves that the line was put in by the payer, that the destination lines are in the same
   currency, and that the remainder is a line in the source deal. The money does not leave escrow; the network does not
   see the amounts.
4. **A move opens the destination deal or puts a role's deposit into it** — with the same hidden condition as a lock.

5. **Pooled deal** (`pool: true`): lines of different payers are moved into one deal; the first move opens it, the
   others are put in without a role; the recipient gets all the lines, and on a refund each payer gets their own. This
   is how campaign pledges come together in one contract with the contractor.

## Consequences
- Order coverage becomes real: money and securities are locked from the order until settlement instead of returning to
  the wallet.
- The network sees the link between the source deal and the destination deal (not the amounts and not the people).
- Whoever names the destination answers for its correctness: a party checks the plan itself and disputes before the
  arbiter.
- The payer may not make the move; what then happens to their line is decided by the source deal's plan (for example, a
  payout to the injured parties).
