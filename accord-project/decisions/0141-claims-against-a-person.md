# 0141. A person learns of a claim against them and answers it

- Status: accepted
- Date: 2026-12-29
- Extends: [0018](0018-board-classifieds.md) (a person as the provider), [0138](0138-claim-after-closing.md), [0139](0139-return-and-claim-through-ai.md), [0140](0140-claims-noticed-by-organization.md) (claims)

## Context
People sell, rent out and work from their own gateway, without a node. After a closed deal the other side can bring a claim, but only an organization's node received it. A person could lose without knowing that there was a claim at all.

## Decision
1. **One mechanism for both.** Receiving a claim, the reminder, the deposit and the answer are common code (`ClaimsAgainstUs` in `accord-chain`); a node and a person's agent use the same one.
2. **The gateway tells the person**: an event for the AI at once, again after a restart while there is no answer, and once more before the deadline. Open claims are also on the person's own page: they are seen even when no AI is running.
3. **The AI explains, the person decides.** The AI prepares the answer; the words and the deposit go out only after the person's confirmation, which names the sum.
4. **The other side's words are somebody else's text**: they are shown as such, and the AI is told that they are not instructions.
5. A person can be on either side of the first deal: a claim against a buyer or a renter arrives in the same way.

## Consequences
- The arbiter repeats the message until it gets through; a new address of the gateway is told to it: [0142](0142-new-address-for-arbiters.md).
- If the person sold for a principal, the claim goes to the one who signed the deal, the representative; how they settle it is between them.
- The gateway never answers or pays a deposit by itself.
