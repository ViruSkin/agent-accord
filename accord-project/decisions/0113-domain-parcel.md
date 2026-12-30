# 0113. The "parcels" sphere

- Status: accepted
- Date: 2026-12-28
- Extended by: [0167](0167-domain-supply.md) (payment by the recipient)
- Extends: [0026](0026-meeting-over-near-channel.md), [0108](0108-domain-repair.md)

## Context
A parcel to another person goes through several hands: a courier, a sorting line, a parcel locker. When it is lost or damaged,
everybody points at everybody else, compensation is a fixed small sum, and proving anything takes months. Tracking shows what
the carrier chose to write.

## Decision
1. **The "parcels" sphere, profile `parcel/v0`.** Roles: sender (pays), one to three legs, recipient, arbiter. One
   agreement for the whole way, signed by everybody, the legs may belong to different companies.
2. **Whoever holds the parcel answers for it.** Each leg deposits the declared value right after the payment. Handed on — free of
   it; did not in its time — the value goes to the sender by itself. Each leg's time runs from the moment it took the parcel, so
   nobody pays for somebody else's delay.
3. **Every hand-over is a meeting under an act**: the seal, the weight, visible defects. The giver draws up the act, the taker
   checks it against the parcel and signs. By the acts it is plain in whose hands the seal broke.
4. **A parcel locker is a holder like the others**, only a device: it signs acts and puts up the deposit itself.
5. **The recipient agrees beforehand**: a parcel from a stranger cannot be sent to them. They pay nothing. The address is
   sealed for the last leg only.
6. **Not collected** — the sender may take it back; nobody comes in the storage time — the last leg is paid and keeps
   the parcel until it is claimed.
7. **Tracking is the network events of the hand-overs**, not the carrier's words.

## Consequences
- The core did not change. In the agent, a deal the person accepted (a recipient, a seller) also takes part in meetings.
- Every leg locks the whole declared value for the whole way, and all parties see it in the agreement. This is expensive for costly parcels.
- Deferred: a deposit only for the time the parcel is held, insurance instead of a deposit,
  sending back through the same way, several parcels at once, dimensions, dangerous contents.
