# 0148. The principal is told what was bought with their money

- Status: accepted
- Date: 2026-12-29
- Extends: [0097](0097-allowance.md) (allowance), [0147](0147-return-and-claim-with-anothers-money.md) (returns and claims with somebody else's money)

## Context
A principal saw on the network that their allowance was spent, but not on what. The deal was only with the representative. If the representative was gone or did not want to bother, the goods
could not be returned and nobody could complain.

## Decision
1. **The representative's agent tells the principal** as soon as the money is spent: `power.deal` with the signed deal, the keys of its sealed parts and the addresses of the sides. It repeats
   until it gets through, also after a restart. The address of the principal comes with the power of attorney.
2. **The principal's agent checks it**: signed by all, made in the principal's name by the sender, the money comes back to the principal.
3. **What nobody has told about is seen.** The network names every deal an allowance was spent into; those without a word are shown as unexplained, with the sum.
4. **The principal can act alone**: return the goods and make a claim. They are named in the deal itself (`principals`), so the shop and the arbiter accept them as its side.
5. **The key of the buyer's role goes to the principal too.** The return of the tax is signed with it. The money in the deal is theirs, so there is nothing to protect from them.
6. **The shop and the arbiter check the address**: a refund and a ruled sum go only to the address in the purchase, whoever asks. In 0147 this was kept by the representative's agent.
7. A claim the representative makes about such a purchase is told in the same way.

## Consequences
- The same works for devices that order by themselves (0110): the owner can return what the device has bought.
- A purchase the representative paid for with their own money is not told: the money is not the principal's.
- If the representative and the principal both want to return the goods, the shop counts what is left; for a second claim the first one is shown.
- A power of attorney given before this change has no address in it: the principal gives a new one. The same if the principal has moved.
- If the shop has moved, the principal does not find it: the arbiters tell its new address only to those they gave a quote to (0144). *(Changed by [0153](0153-everybody-finds-a-side-that-moved.md): the principal can ask too.)*
- An allowance out of a joint purse: a return goes to the address in the power of attorney, which is the person's own, not the purse's. *(Changed by [0149](0149-allowance-goes-back-to-whoever-paid.md): it goes to the purse.)*

## Rejected
- The deal on the network, sealed for the principal: everybody would keep for ever what concerns two.
- The principal asks the representative: whoever wants to hide a purchase would not answer, and the principal would have to know when to ask.
