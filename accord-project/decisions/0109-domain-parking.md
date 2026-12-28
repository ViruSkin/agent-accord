# 0109. The "parking" sphere

- Status: accepted
- Date: 2026-12-28
- Extends: [0026](0026-meeting-over-near-channel.md), [0107](0107-sums-in-meeting.md)

## Context
Parking is a short, cheap deal; there are many of them, and the price is not known until the end. Today:
- every car park has its own app with registration and a card;
- lose the ticket and you pay for a full day;
- the tariff on the board and the tariff at the till differ;
- the car's number plate and parking times pile up with the car park's owner.

## Decision
1. **The "parking" sphere, profile `parking/v0`** (`accord-protocol/spec/domains/parking`). Roles: driver, car park,
   arbiter.
2. **The place is held by a deal.** The driver locks the cap for the whole permitted time. If they did not come,
   everything goes back.
3. **Entry and exit are meetings at the gate** on a time mark. Both sides signed the time, so there is nothing to argue
   about; there is no ticket and nothing to lose.
4. **Both sides calculate the bill** by the tariff from the quote: free minutes, a started step, a daily cap. The phone
   confirms the exit only if the bill and the amount's hash match. The excess comes back at once. A tariff that changed
   during a stay does not apply to it.
5. **The phone died** — the car park records the exit without confirmation, and the money goes after the objection
   period. **Stayed longer than permitted** — the cap is paid and no more; the agent warns in advance.
6. **The car park does not know who came**: it needs neither a name nor a number plate.

## Consequences
- The core did not change.
- Deferred: finding car parks through an indexer, a gate mark without internet, a monthly pass (these are recurring
  payments, as in home lease), staying beyond the maximum time, damage to a car while parked.
