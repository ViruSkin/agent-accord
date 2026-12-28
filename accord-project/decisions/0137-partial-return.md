# 0137. Return of a part of a purchase

- Status: accepted
- Date: 2026-12-29
- Extends: [0041](0041-commerce-cancel-return.md) (returns), [0136](0136-tax-back.md) (tax back)

## Context
A purchase could be returned only as a whole and only once. One thing out of five did not suit — all five had to be brought back.

## Decision
1. **The buyer names what to return**: goods and quantity. Without a list it is everything that is left.
2. **Several returns for one purchase.** Each is a separate deal, as before. The shop counts what has been returned or is on its way; no more can be returned than was bought.
3. **What was not brought in time does not count**: the money went back to the shop, and the goods can be returned again while the term lasts.
4. **The price is the one in the agreement.** If the shop received less than the price — by a ruling or a settlement — the shortage is divided among the goods. All returns together give exactly what was received.
5. **Goods sold by weight are not returned, but they no longer stand in the way** of returning the other goods of the order.
6. **The tax** goes back for the returned goods, by the kind of each; the kind is written next to the goods in the sealed quote.
7. **Two returns at once**: the shop computes the sum again when it accepts and when it locks the money. A quote from before another return is refused, and the buyer asks for a new one.

## Consequences
- The core has not changed; this is all in the commerce profile.
- The terminal at the counter gets the list of goods that must be brought.
- Still deferred: return by courier, exchange, warranty after the return period.
