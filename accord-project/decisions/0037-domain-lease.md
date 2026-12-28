# 0037. The "home lease" sphere and the general rule of recurring payments

- Status: accepted as a direction
- Date: 2026-12-04
- Closes an open question: the recurrence frequency of an AP2 mandate (`frequency`, spec 14)

## Context
Until now every deal was paid in full when concluded. A home lease is the first sphere where payment follows a schedule
over months and the whole amount cannot be locked in advance. Known abuses:
- letting someone else's flat: showing keys and photos, taking the deposit and disappearing;
- not returning the deposit, "finding" damage that was there before check-in;
- the landlord does not acknowledge a payment and evicts "for debt";
- the tenant stops paying and does not move out.

The AI gateway checked only the number of payments and the budget of an AP2 mandate: "once a month" was not checked.

## Decision
1. **The "home lease" sphere, profile `lease/v0`** (`accord-protocol/spec/domains/lease`): a flat, a house, a room for
   months.
2. **The general rule of recurring payments is in the core** (spec 05 §Recurring payments):
   - the main agreement covers the whole term: the deposit and whatever is paid at once;
   - each following period is a separate agreement with a reference to the main one; the money goes to the recipient at
     once; the signed agreement is the receipt for the period, so the landlord cannot "fail to notice" a payment;
   - the payer's agent pays by a one-shot trigger on the payment day from the agreement (not by polling), and only the
     amount from the agreement; the recipient does not charge anything itself;
   - non-payment is a debt in the closing act, taken from the deposit; otherwise it goes to the arbiter.
   The core introduces nothing new: payouts, a deposit, the condition language and quotes already existed.
3. **The frequency of an AP2 mandate** goes by calendar dates (spec 14): `MONTHLY` means no earlier than the same date
   of the next month (for the 31st, the last day of a short month); the time of day does not matter.
4. **The right to let is the title document** `lease.title`: a holder document (like a prescription or a policy), signed
   by the property registry — an organization with the claim `title_registry` in its passport. The landlord shows it in
   the quote, and the tenant's agent checks the signature, the holder and the home. Someone else's document cannot be
   presented: its holder is different.
5. **Check-in and move-out acts** with a meeting over the near channel (as in vehicle rental): photos, meters, keys. The
   move-out act has the debt (started months minus paid ones) and the damage; the tenant's agent recomputes the debt
   itself, the damage is accepted by the person. Only this amount goes from the deposit to the landlord.
6. **The arbiter is mandatory** in the contract, drawn by lot from the common ones. Monthly payments have no arbiter.

## Consequences
- The rule of recurring payments suits subscriptions with a deposit, contract maintenance and a course of treatment.
- Deferred: renewal and price changes (a new agreement), early move-out with notice, utility payments,
  several tenants, a guarantor, a gateway for AI in this sphere. Eviction is a matter of law, not of the protocol.
