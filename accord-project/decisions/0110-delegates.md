# 0110. Delegates: devices and bots that order by themselves

- Status: accepted
- Date: 2026-12-28
- Relies on: [0063](0063-staff-deal-keys.md) (role key of one deal), [0026](0026-meeting-over-near-channel.md) (meeting), [0096](0096-power-of-attorney.md) and [0097](0097-allowance.md) (acting for another person)

## Context

A person's things and programs can notice a need before the person does: a supply runs out, a part wears down, a term
ends. The person wants some of this ordered without a question, some only after a question, and some never. A household
device is the weakest place in the system: it is rarely updated and easy to hack. So it cannot hold money, the person's
keys or the rules themselves.

## Decision

1. **A delegate** is a device, vehicle or bot with its own key. It is not a party to deals: the party is the person, and
   the counterparties see nothing new. The delegate only states a **need** to the person's agent.
2. **The agent decides.** It finds an offer itself and compares it with the rules the person approved: buy without
   asking, ask the person, refuse. Conditions are checked against the signed listing or quote, not the delegate's words.
3. **An automatic rule always has a ceiling**: the most per order and a limit per period. Without them the agent does
   not accept the rule. Above the ceiling or the limit it is not a refusal but a question to the person.
4. **The limit is reserved before the deal is concluded** and is not returned on failure: two needs at once cannot both
   take the rest, and an unclear outcome does not open a way to spend again.
5. **A delegate can meet the other party** if its rule says so: it gets the role key of that one deal by the mechanism
   for staff (ADR 0063). It signs an act only after asking the agent; what the agent cannot judge, the person decides.
6. **Taking the permission back works at once**: needs are no longer accepted and open questions are void.
7. **The core knows no spheres.** What can be ordered is a service from the examples: goods and repairs for now.

## Rejected

- **Giving the device money or a power of attorney.** An allowance (ADR 0097) limits the loss, but not what is bought:
  the holder may spend it in any deal. It remains possible for a representative who must work when the agent is offline.
- **Rules in the device.** Whoever hacks the device also controls its rules.

## Consequences

- A hacked delegate can order, within the limits, things the person already allowed, to the person's own address, and
  can ask questions (no more than five open at a time). It cannot change the address, the seller's price or the rules.
- The person's agent must be online; without it the delegate can do nothing.
- A role key already issued cannot be revoked: until its deal closes, a stolen device can confirm a meeting in that deal.
- After a restart of the agent, open needs fail and must be stated again with a new id; the limits remember what was spent.
