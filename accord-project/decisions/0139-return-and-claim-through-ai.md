# 0139. Returns and claims through the person's AI

- Status: accepted
- Date: 2026-12-29
- Extends: [0137](0137-partial-return.md) (partial return), [0138](0138-claim-after-closing.md) (claims), [0127](0127-joint-purse.md) (joint purse)

## Context
Returns and claims existed only in the code of the agent. A person who talks to an AI could buy through the gateway, but not give anything back or complain.

## Decision
1. **A claim is a tool of the gateway core** (`accord_claim`): it works for any closed deal with an arbiter, whatever the sphere. The person sees whom it is against, the sum and the arbiter's fee, and confirms.
2. **One claim at a time.** A repeated call goes on with the claim that has begun; after a ruling there is no second one.
3. **A return is a tool of the commerce example** (`commerce_return`): the shop names the sum and the place, the person confirms. If the shop's terms change while the person is thinking, nothing is agreed and the person is asked again.
4. **The goods are given back by the person**, over the near channel, with consent on their own page. The AI cannot do it.
5. **The money comes back to whoever paid.** A return of a purchase from a joint purse goes to the purse; a claim about it too. If somebody else paid (an allowance from a principal), the agent does not arrange a return: the money would come to the wrong hands. *(Replaced by [0147](0147-return-and-claim-with-anothers-money.md): it does, and the money goes to whoever paid.)*
6. **The agent remembers where the other side was** when the deal was concluded: a return or a claim comes days later.
7. **Before a purchase the person sees** the shop's rules of return and is told if there is no arbiter to complain to.

## Consequences
- Rule 5 is kept by an honest agent; the shop pays where the agreement of the return says.
- The arbiter's fee in a claim is paid by the member who makes it, from their own money, even if the purchase was from a joint purse.
- Deals concluded before this change have no remembered address: a return is not possible through the gateway, and the arbiter cannot tell the other side about a claim.
