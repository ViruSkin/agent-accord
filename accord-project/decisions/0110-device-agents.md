# 0110. Device agents: appliances, vehicles and bots that order by themselves

- Status: accepted
- Date: 2026-12-28 (revised the same day: in the first version the device only asked its owner's agent to buy)
- Relies on: [0096](0096-power-of-attorney.md) (power of attorney), [0097](0097-allowance.md) (allowance), [0026](0026-meeting-over-near-channel.md) (meeting)

## Context

A person's things and programs can notice a need before the person does: a supply runs out, a part wears down, a term
ends. The person wants some of this ordered without a question, some only after a question, and some never. It must work
while the person's own agent is offline.

## Decision

1. **A device is an agent**: a participant with its own key. It searches, requests quotes, concludes deals, pays and
   meets the other party itself. The owner's agent takes no part in a purchase.
2. **It acts for its owner** with what already exists: a power of attorney (ADR 0096) names the spheres and the term, and
   an allowance (ADR 0097) is the money. Refunds and the remainder belong to the owner. A device needs no passport.
3. **The owner's rules** go to the device with the power of attorney: buy without asking, ask, never. "Without asking"
   always has a ceiling per order and per period. The device follows the rules; counterparties do not see them.
4. **A question waits on the device** until the owner answers. An owner who was offline gets it on connecting, with no
   polling. A "yes" is not only words: the owner opens an allowance for exactly this order.
5. **Taking the permission back** is the revocation of the power of attorney on the network: counterparties refuse the
   device from that moment and the unspent money returns, whether the device is online or not.
6. **When something is wrong** with an order (the owner says so, or the device notices), the device stops the payout at once:
   that costs nothing and a term may be running. A dispute needs a deposit, the arbiter's fee, so it is the owner's
   decision: their "yes" opens an allowance for exactly this fee, and the device puts it up in its own role. The
   deposit and the refund belong to the owner. After a "no" the payout stays stopped until the parties settle.
7. **Responsibility.** The standard fixes the powers and the amount. How a device protects its key and follows the rules is
   the responsibility of its maker.

## Rejected

- **The device asks the owner's agent to buy for it.** Then there is no device agent on the network at all, and nothing
  works while the owner is offline.
- **Showing the rules to counterparties or the network.** They would reveal the owner's habits; the amount is enough.

## Consequences

- The network guarantees the amount and the spheres; the choice within them is the device's.
- The owner needs a passport: the power of attorney is signed with it.
- A device has no money of its own: whatever it pays, a fee included, is the owner's and comes back to them.
- Every party of a deal must agree to check powers of attorney; one that does not refuses the device.
- The core knows no spheres: what a device can order comes from the examples: goods with delivery,
  restaurant food, films and music, repairs, parking.
- A ride ordered by a device needs the passenger's own phone at the car: the meeting is signed by the one who is there. It is not covered.
