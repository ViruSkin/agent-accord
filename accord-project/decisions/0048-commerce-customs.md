# 0048. Customs for purchases abroad

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0041](0041-commerce-cancel-return.md) (commerce), [0039](0039-domain-gov.md) (government services)

## Context
A person in Thailand buys paint from a shop in another country. The parcel will be held at the border until the duty is
paid. Who calculates the duty, who pays it, and how does the shop learn that it can ship? Customs does not need to see
the whole deal. The shop does not need to know how much the buyer paid to the state.

## Decision
1. **The invoice is a document from the shop to the buyer**: lines with HS codes and values, signed by the shop. The
   buyer cannot forge the value, and customs sees only the invoice, not the deal.
2. **Duty by an open tariff**: customs calculates it, the agent recalculates it independently. Below the threshold the
   release is immediate. Otherwise there is a separate deal with customs: the duty in escrow, the release on a network
   event; if customs did not release by the deadline, the duty goes back.
3. **The release is a document from customs to the buyer.** The buyer shows it to the shop. The shop checks that it was
   signed by the customs of the country it ships to, and that the release is for this invoice and this deal. Without a
   release it does not send the goods across the border.
4. The duty is paid before shipping, so the parcel crosses the border without stopping. The handover term in such a deal
   is longer: it includes customs clearance.

## Consequences
- The core did not change. Customs is a node on the node framework, like an agency.
- Deferred: import VAT, duty refund when goods are returned, disputes over the HS code, export restrictions.
