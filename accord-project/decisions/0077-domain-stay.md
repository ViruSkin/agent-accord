# 0077. The "hotels" sphere: stays by the night, cancellation by the rules, check-in by meeting

- Status: accepted as a direction
- Date: 2026-12-14
- Extends: [0037](0037-domain-lease.md) (home lease, the right to let), [0013](0013-domain-rental.md) (deposit and
  acts), [0065](0065-credential-copies.md) (passport copy), [0076](0076-on-site-handover.md) (on-site handover)

## Context
A hotel, a guesthouse or an apartment for a few nights is the most common accommodation on a trip. Home lease (ADR 0037)
is about months and recurring payments. Here the deal is short and the risks are different:
- the booking is confirmed, but on arrival there is no room: the guest is "relocated" or sent off to look on their own;
- the room does not look like the photo; one thing was booked, another is given;
- a "resort fee", a tax, a cleaning charge are added at reception: the price in the booking was not complete;
- cancellation rules are changed retroactively or not honoured: a "free cancellation" is not refunded;
- the deposit is blocked on a card for weeks, or the passport is taken "until check-out";
- the passport is copied in full to register the guest;
- the intermediary platform takes 15–25% from the host, and reviews on it are bought.

## Decision
1. **The "hotels" sphere, profile `stay/v0`** (`accord-protocol/spec/domains/stay`): a hotel, a guesthouse, apartments
   and a private host's room by the night. Roles: **guest** (a person through an agent), **host** (a node: a hotel or a
   private individual) and **arbiter** (mandatory, drawn by lot from the common ones). The core does not change. A stay
   longer than a month is a home lease (ADR 0037).

2. **The right to receive guests.** A hotel has an organization passport with the `lodging_license` claim from the
   registry of its jurisdiction. A private individual has a title document (ADR 0037) or the owner's permission. The
   host shows it in the quote and the guest's agent checks it. What the law requires of a private individual is decided
   by the jurisdiction, not the protocol.

3. **Catalogue and booking.** An indexer with the `stay` schema: a place card (kind, address, amenities) and **room
   types** (capacity, beds, area, photos, price per night "from"). Only the host knows the free dates: the agent
   requests a quote for its dates, and the host answers with a price and rules.

4. **The price is complete.** A quote for dates gives the total for the whole stay: nights, taxes and fees as separate
   lines but in one amount. On site the host takes nothing beyond it except the deposit from the same quote. The agent
   checks the total against the "from" price in the catalogue and against the sum of the lines. Extras (transfer,
   minibar, breakfast not included in the price) are a separate deal.

5. **Cancellation rules are in the payment plan, not in the text.** The quote has steps
   `cancel: [{ until, refund_bp }]`: up to which moment what share is returned (for example, all of it up to 48 hours
   before check-in, half up to the day of check-in). The payment for the stay is split into lines by step; a step's line
   is cancelled if the guest's cancellation reached the network before its deadline. The network executes this itself,
   at the moment of the fact: rules cannot be changed retroactively, and a cancellation cannot go "unnoticed". Deadlines
   are counted from the locking of the payment; the quote converts the check-in time into them.

6. **Check-in is an on-site handover (ADR 0076).** The host draws up a **check-in act**: room, room type, photos of its
   condition. The guest's agent checks the room type against the booking and confirms the meeting over the near channel
   for the act's hash, after the person's consent. The `checked_in` fact with this confirmation is the handover itself.
   - If the room type is wrong or the room is not as in the photo, the guest does not sign, and after check-in the guest
     can open a dispute within the **claim period** `claim_ms` (for example, an hour). Without a dispute the payment for
     the stay goes to the host when this period ends.
   - The host receives the payment for the whole term after check-in: the stay is sold as a whole. Early check-out is in
     "Deferred".

7. **No room.** On booking, the host puts in a **host bond** of at least one night. If it admits that it cannot
   accommodate the guest (the `walked` fact), the guest gets everything back plus compensation from the host bond. If it
   did not check the guest in by the deadline and did not admit it, there is a dispute: the arguments are the meeting
   that did not happen and the marks of the guest's device; if the ruling is in the guest's favour, the compensation is
   the same.

8. **No-show.** The guest did not check in by the end of the check-in day and there is no cancellation or dispute: the
   host gets what a late cancellation would not have returned; the rest goes to the guest. The host bond is returned.

9. **The guest's deposit is in the network's escrow,** not on a card and not in the form of a passport. Check-out is a
   **check-out act** with a meeting (ADR 0076). The deposit is returned by itself when the claim period after check-out
   ends. The host claims damage with the `damage` fact within this period, and then the arbiter decides; the host cannot
   withhold the deposit itself. If the guest did not check out by the deadline and there is no act and no dispute, an
   extra night is taken from the deposit at the night price from the quote.

10. **Guest registration required by law** is a passport copy on a one-time key (ADR 0065), with only the fields
    required by the law of the host's jurisdiction, sealed for the host. The host does not take the guest's passport and
    does not copy it in full.

11. **The digital key** is a `stay.key` document held by the guest: room and term, with the access data sealed for the
    device's key (like an eSIM profile, ADR 0075). The door opens over the near channel. The host issues it at check-in
    and revokes it at check-out; when the term ends, the key stops working by itself.

12. **Reviews** only for a closed deal (ADR 0053, 0064): a review is left by someone who stayed, not by just anyone.

## Consequences
- What is new for spheres is cancellation rules as plan lines with their own deadlines: they suit tickets, tours and any
  booking.
- The core does not change: cancellation steps are payouts with a condition on the time of a fact, check-in and
  check-out are an on-site handover, the key is a document.
- There is no intermediary: the host pays only the network (no fees) and an indexer, if it charges for display.
- Deferred:
  - early check-out and extension on site;
  - several rooms in one booking, group bookings;
  - payment on site and bookings without prepayment;
  - a price that changes with demand (for now, the quote's price for the dates);
  - breakfast and services included in the price by choice;
  - a gateway for AI.
