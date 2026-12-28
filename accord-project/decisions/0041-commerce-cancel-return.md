# 0041. Order cancellation and purchase return

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0004](0004-payment-crypto-escrow.md) (payment), [0026](0026-meeting-over-near-channel.md) (meeting)

## Context
Commerce lived without two ordinary things. If you change your mind before dispatch, you wait for the handover deadline
although the shop has not packed anything yet. If you bought something and it did not suit you, there is no way to
return it: the shop already has the money, and everything depends on its goodwill. A return is the same hand-to-hand
meeting, only in reverse, and with the same danger: whoever gives first takes the risk.

## Decision
1. **Cancellation** is the buyer's `cancel` fact in the full refund condition, as long as there is no `handed_over` (for
   pickup, no handover at the counter). The network returns the money at once; the dispute "did the shop hand it over in
   time" is resolved by the order in the block. The shop records the handover in the network before it gives the parcel
   away.
2. **A return** is a separate deal `commerce/return/v1`, in which **the shop pays**:
   - the return rules (days, the deadline to "bring it back") are open in the purchase quote, and therefore signed;
   - the amount is what the shop received; the shop itself locks it after the deal is concluded;
   - the money goes to the buyer on their `handed_back` fact with a meeting proof from the shop's terminal. The buyer
     has the shop's signature, the shop has the goods: nobody is left with nothing.
   - if the goods are not brought by the deadline, the money goes back to the shop.
3. The node can now answer a meeting (`Node.answerMeeting`): previously only the node challenged and only the person
   answered.

## Consequences
- The core did not change: everything rests on the condition language and the meeting.
- Deferred commerce items are closed: the reserve (until the quote expires), atomicity of a combined route (ADR 0038).
- Deferred: customs, partial return and exchange, warranty after the return period, a refusal to accept a return
  contrary to the rules.
