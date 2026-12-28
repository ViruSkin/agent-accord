# 0098. Power of attorney on the responding side

- Status: accepted
- Date: 2026-12-17
- Extends: [0096](0096-power-of-attorney.md)

## Context

Under ADR 0096 only the offer's author shows a power of attorney: the representative buys for the principal. But a
representative can also be on the other side: letting an owner's flat, selling an elderly mother's item, taking an order
for a craftsman. They do not write the offer: they answer with a quote and give acceptance.

## Decision

1. An acceptance gets an optional field `principal: { principal, power }` — on whose behalf the party accepts, with a
   presentation of the power of attorney. The acceptance's signature covers it; the document is issued to the party
   itself; it applies to all its roles in the offer.
2. The author checks such a power of attorney before sending out `agreement.complete`, by the same rules the provider
   uses to check the author's power of attorney (signatures, passports, limits, revocation in the network at that
   moment). If it cannot check, it refuses. Nothing has been spent: the payment is locked only after conclusion.
3. A party MAY name the principal in advance (the profile puts it in the quote); then the author requires acceptance on
   behalf of exactly that one.
4. The money goes to the principal: the profile puts their payout address in the quote. The principal's side sees the
   line in network events and claims the payout itself; the representative does not touch the money.

## Consequences

- Revoking the power of attorney stops the next deal at the moment of the author's check; concluded ones remain.
- Who acts for whom in an agreement is given by the offer's `principals` and the acceptances' `principal`
  (`principalsOf` in the core).
- An example is the classifieds board: a son sells his mother's item, and the money comes to her.
