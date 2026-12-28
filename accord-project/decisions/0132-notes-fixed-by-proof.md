# 0132. A note made by somebody else does not depend on their word

- Status: accepted
- Date: 2026-12-28
- Extends: [0009](0009-accord-money-issuers.md) (shielded wallets), [0127](0127-joint-purse.md) (joint purse), [0131](0131-purse-moves-by-assembly.md)

## Context
A note is spent by whoever knows its amount and randomness. Usually the owner learns them from the encrypted part written by the maker of the note, and the network cannot check what is inside. When
somebody pays, that is their own concern: a payment the recipient cannot read is no payment. But some notes are made by one person and belong to others: the change of a joint purse,
the payout or the refund of a deal that the other side has claimed first.

## Decision
1. **The proof fixes such a note.** Its randomness is computed from what both sides know anyway: for a purse — the members' secret and the notes spent, for a deal — the opening of the line.
2. **The amount is published under a mask** made of the same secret: the owner reads it, for the others it is a random number.
3. **The wallet computes its notes itself**, on the event and again after a restart. The encrypted part remains a convenience.
4. **An exception** is the payout of a role filled by lot: the key of its seat is known to the parties, so the note keeps a randomness of its own, and only the drawn one may claim it (ADR 0122).

## Consequences
- Whoever claims a line or spends from a purse cannot hide from the others what is theirs.
- Two more field elements in a claim, one in an operation of a purse; the network learns nothing new about amounts.
- The circuits `claim`, `claimtax`, `purselock`, `pursepay` have changed.
