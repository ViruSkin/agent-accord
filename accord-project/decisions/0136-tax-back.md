# 0136. Tax back when a purchase is returned

- Status: accepted
- Date: 2026-12-29
- Extends: [0041](0041-commerce-cancel-return.md) (returns), [0099](0099-tax-in-deal.md), [0134](0134-tax-sealed-in-proof.md), [0135](0135-kinds-of-tax.md) (tax in the deal)

## Context
A return is a separate deal in which the shop pays the buyer the whole price. The tax on that price stayed with the treasury: the shop paid it out of its own money for a sale that did not happen.

## Decision
1. **The shop asks the treasury, and the treasury pays.** The network is not involved: it holds no money of the treasury and cannot see which deal returns which.
2. **The proof is what the network has already recorded**: the purchase was taxed, the treasury received this tax for it, and the money of the return deal has gone to the recipient. The treasury checks all this itself.
3. **The buyer's signature links the two deals.** The buyer signs, with the key of the purchase, which deal returns the money, to which address, and what the sum consists of. The shop does not accept a return without it.
4. **The rate is the one at the time of the purchase**: the shop shows the table, the network keeps its hash with the payout.
5. **By parts, but never more than was withheld.** The treasury counts what has been returned of each kind; everything returned gives exactly the tax that was withheld.
6. **Once for a return.** The refund is recorded together with its note before it is paid. Asked again, the treasury gives the same answer.
7. **The shop does nothing by hand.** Its node asks when the return is over. If the treasury cannot be reached, the request is kept and repeated with growing pauses.

## Consequences
- The treasury learns the amounts of the purchase and of the return, the kinds of goods and the one-time keys. It learns neither the names nor what was bought; it does see the two wallet addresses, so it can tell that two returns are of the same wallet.
- The treasury keeps money for refunds: a tax authority that takes everything out of the wallet at once cannot answer.
- A seller and a buyer acting together may return the money on the network and give the goods back only on paper; as with any return, that is for an inspection and a warrant.
- The mechanism belongs to the core: any sphere where money goes back by a separate deal can use it. It is connected in commerce.
- The rate table has the treasury's address for requests (`treasury.url`).
