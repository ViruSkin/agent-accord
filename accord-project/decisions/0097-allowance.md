# 0097. Allowance: spending within an amount

- Status: accepted
- Date: 2026-12-17
- Extends: [0096](0096-power-of-attorney.md) (power of attorney), [0094](0094-line-move.md) (line move)

## Context

Under a power of attorney (ADR 0096) the representative concludes a deal for the principal but pays with their own
money. The guardian of an elderly person or the parent of a child needs the principal's own money: to spend it within an
amount without receiving it into their own wallet. The limit must be held by the network, not by the representative's
honesty, and the money must remain the principal's: a refund under a deal must not go to the representative.

## Decision

1. **An allowance** is an ordinary shielded deal: the payer is the principal, the line is in the representative's name.
   Its payout declares spending by the recipient: `move: { fact: 'spend', by: 'representative', delegate: true }`. Only
   the principal can give it (`give`) and close it (`close`, the remainder goes back).
2. **Spending** is a new transaction `shield.escrow.spend` and a circuit `spend`: like a line move (ADR 0094), only proven
   by the recipient of the line rather than the payer. The payer (`owner`) carries over into the lines of the
   destination deal and into the remainder unchanged: it is their money.
3. **Refunds go to the principal.** The transaction carries line openings for the payer too (`payer_openings`,
   `rem_payer_opening`); the principal's side learns them from network events and claims the refund itself.
4. Where to spend is named by the representative's `spend` fact: the destination deal and the hash of its plan and keys,
   as with a move.

## Consequences

- The limit is the amount of the allowance: no more than the line can be spent, and the money does not go into the
  representative's wallet. But they can spend it in any deal, including one where they are the recipient; this is a risk
  the size of the amount, as with a card handed over with a limit. The principal sees every spend (the `moved` event)
  and closes the allowance with a single fact.
- The power of attorney (ADR 0096) and the allowance are independent: the parties to a deal are still shown the power of
  attorney, and the allowance only pays. An allowance opened under a power of attorney is closed by the principal's
  agent itself at the moment of its revocation (a network event; after a restart, a single check), even if it was
  revoked not by the principal but by an authority.
- There is no new cryptography: the `spend` circuit is the `move` circuit with a different ownership check.
