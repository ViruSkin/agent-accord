# 0149. The money of an allowance goes back to whoever has put it in

- Status: accepted
- Date: 2026-12-29
- Extends: [0127](0127-joint-purse.md) (joint purse), [0147](0147-return-and-claim-with-anothers-money.md), [0148](0148-principal-is-told.md)

## Context
An allowance may be opened out of a joint purse, for example for a common device. The network returned the unspent rest and cancelled orders to the purse. But the deal named as the buyer's
address the one from the power of attorney — the personal address of the member who had connected the device. A return or a claim later paid that member, not the purse.

## Decision
1. **The address in the deal is that of the allowance's payer.** The representative sees it in the line of the allowance: it is the one the network itself returns the money to.
2. **The full address comes with the permission** (`back` in `device.grant`): the line has only the short one, without the key for the notes. It is taken only if it is the same address as in the line.
3. **An allowance may pay the arbiter's fee for a claim** if the purchase was made for the same principal; the addresses of the two may differ.
4. **The person sees that the money goes to the purse**, by its name, before they confirm a return or a claim.

## Consequences
- Goods a common device has bought are returned by the member who connected it, and the money is in the purse; the same for claims.
- One representative may have allowances of the same principal from several sources: each purchase goes back to its own.
- A principal who has moved to another wallet opens a new allowance, and purchases from it go back to the new address, without a new power of attorney.
- Only the member who connected the device is told what it has bought; the others see the allowance in the account book. *(Changed by [0150](0150-members-act-for-common-purchases.md): all members are told.)*
- Films and music a device bought by itself named the address of the device; now the owner's, so the owner is told about them too.
- Purchases made before this change go back to the address written in them.

## Rejected
- The purse's address in the power of attorney: it is one per principal and is not replaced, so personal and common money would be mixed.
- The member passes the money on to the purse: it depends on their will.
