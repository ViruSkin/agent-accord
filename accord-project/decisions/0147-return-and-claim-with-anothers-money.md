# 0147. Returns and claims for a purchase paid by somebody else

- Status: accepted
- Date: 2026-12-29
- Extends: [0097](0097-allowance.md) (allowance), [0138](0138-claim-after-closing.md) (claims), [0139](0139-return-and-claim-through-ai.md) (returns and claims through the AI)

## Context
A representative buys for a principal from their allowance. The deal is the representative's, the money is the principal's. Such a purchase could be neither returned nor complained about: the agent
refused, so that the money would not come to the wrong hands (0139, item 5).

## Decision
1. **The representative arranges it, the money goes to whoever paid.** The address is the one in the purchase, for a return and for a claim. The principal's agent takes the money itself.
2. **The representative sees the line, but cannot take it.** Whoever locks the money encrypts the opening of the line for one more reader (`copies`). Without it the representative
   would not know that the refund is locked, and would give the goods back blindly.
3. **The shop always sends the copy**, also when the buyer paid themselves: the network does not see from it that the money is somebody else's.
4. **The arbiter opens the ruled amount to whoever gets the money**, not only to the sides. Otherwise neither a principal nor a joint purse could take it.
5. **The fee of the arbiter** is paid from the allowance if the representative says so; what is left of it goes back to the principal. Without this it is the representative's own money.
6. **The person sees whose money it is** before they confirm a return or a claim.

## Consequences
- Returns after the allowance is closed or the power of attorney is revoked still work: the money can only go to the principal.
- A representative who pays the fee themselves does not get it back when the arbiter adds it to the ruled sum: that sum is the principal's.
- The principal cannot return the goods or complain without the representative: the deal is not theirs. *(Replaced by [0148](0148-principal-is-told.md): they can.)*
- That the money goes to the principal is kept by the representative's agent; the shop pays where the agreement of the return says. *(Since [0148](0148-principal-is-told.md) the shop and the arbiter check it too.)*
- Goods for a principal can now be bought from an allowance through the gateway too (`commerce_prepare_purchase`, `from_allowance`).

## Rejected
- Asking the shop for the opening by a message: one more request that may fail at the counter; the network delivers the copy together with the line.
