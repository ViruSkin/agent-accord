# 0078. The "transfer of title" sphere: selling property with registration, money on the registry's fact

- Status: accepted as a direction
- Date: 2026-12-15
- Extends: [0037](0037-domain-lease.md) (title document), [0039](0039-domain-gov.md) (state fee, document revocation),
  [0018](0018-board-classifieds.md) (people sell to people), [0076](0076-on-site-handover.md) (on-site handover)

## Context
It is not enough to hand over a flat, a house, a car, a motorbike or a boat: the right to it is recorded in a registry,
and the sale ends only with the record of the new owner. Today the main fear of both sides here is the order of steps:
- the buyer paid, and the seller did not go to the registry, changed their mind or sold it a second time;
- the seller transferred the title, and the money did not come or not all of it came: "the rest in cash tomorrow";
- that is why bank deposit boxes, letters of credit, notaries and agents were invented, each with its own fee and its
  own timing;
- people sell what is not theirs (with a forged or revoked document), or an item pledged to a bank or under arrest;
- after the deal it turns out that the transfer also costs a state fee and a charge nobody mentioned.

The protocol has something to offer: the money can be locked in the network's escrow, and the registry is an ordinary
organization with a passport that can sign a fact in the deal.

## Decision
1. **The "transfer of title" sphere, profile `property/v0`** (`accord-protocol/spec/domains/property`): the sale of
   property the right to which is recorded by a registry — housing, land, cars, motorbikes, boats. Roles: **seller** (a
   person or organization, the owner according to the registry), **buyer** (a person through an agent, or an
   organization), **registry** (an organization with the `title_registry` claim, a role in the deal) and **arbiter**
   (mandatory, drawn by lot from the common ones). The core does not change. An item without a registry is commerce or
   the classifieds board (ADR 0018).

2. **One title document for all spheres**, type `property.title`: the object (its number in the registry), kind,
   description (address, chassis number), owner. Signed by the registry. Home lease and hotels show the same document.

3. **Registry statement.** The seller's document could be outdated: it was revoked, or the item was arrested or pledged.
   The buyer's agent asks the registry directly and gets a fresh signed **statement**: the valid document, the owner (a
   key, no name), **encumbrances** (pledge, arrest), the time. If the statement is someone else's, lacks the registry's
   signature or shows an encumbrance, there is no deal.

4. **The seller's consent is the agreement itself.** The offer is signed by the owner according to the registry; there
   is no separate application to the registry. The registry is a role of the agreement: its quote (state fee and charge,
   registration term) goes into the offer, like an arbiter's quote. The price is complete: the price to the seller, the
   state fee and the charge are lines of the plan, and the total is their sum.

5. **Money on the registry's fact.** The buyer locks the whole amount in escrow. Only the seller sees the amount of the
   price line: having seen it, they submit an application to the registry. The registry sees its own lines (charge and
   state fee) and registers only when everything is there: it checks the encumbrances once more, revokes the old
   document in the network, issues a new one to the buyer and signs the `registered` fact with the new document's hash.
   By the same fact the network opens the payout of the state fee and charge to the registry and (together with the
   handover, item 6) of the price to the seller.
   - The registry refused (an arrest appeared, the buyer may not own such property): the `refused` fact, everything goes
     back.
   - The registry did not register within the term from its quote: everything goes back by itself.
   - No step requires trust in a party: the seller will not get the money without the record, nor the buyer the record
     without the money.

6. **Handing over the item is an on-site handover (ADR 0076).** The seller draws up a **handover act**: the object,
   keys, documents, condition, photos (for a car, the mileage). The buyer's agent checks the object against the offer,
   and the person confirms the meeting over the near channel. Any order is possible: for a car the handover usually goes
   together with registration, for a flat the keys come after. The price goes to the seller when there is both
   registration and handover.
   - Registered but no handover by the deadline: a dispute, decided by the arbiter (amounts from the plan). The arbiter
     does not make a reverse record in the registry — see "Deferred".

7. **Encumbrances are kept by the registry.** A pledge is made on the application of the lender (a bank), an arrest by
   court warrant (as in ADR 0061). With an encumbrance the registry does not register, and it reports this in the
   statement. It is lifted by whoever imposed it.

8. **Catalogue** — an indexer with the `property` schema: a sale listing (kind, description, price, place; for a car,
   make, year, mileage). The agent does not take the seller's right from the listing: it checks the document against the
   statement.

9. **Privacy.** The statement does not disclose the owner's name, only their key, which must match the seller's key in
   the offer. To the registry the buyer discloses the passport fields needed for the record by law, sealed for the
   registry (ADR 0065).

## Consequences
- What is new for spheres: fulfillment is confirmed not by a party but by a registry, a third participant with its own
  fee and term. This suits any deal that needs a record at an agency.
- The core does not change: registration is a role's fact, refusal and deadline are cancellation of lines, the handover
  is an on-site handover.
- A notary, a deposit box and a letter of credit are not needed to guarantee the order of steps; the state fee is
  visible before the deal.
- Deferred:
  - (pledge payoff from the price for the seller — ADR 0080, purchase credit — ADR 0081);
  - shares and joint ownership, a spouse's consent;
  - sale by power of attorney;
  - a reverse record by the arbiter's ruling;
  - hidden defects after the purchase (part of the price held for an inspection period);
  - sale through the classifieds board with transfer of title;
  - a gateway for AI.
