# 0161. Votes hidden until the deadline

- Status: accepted
- Date: 2026-12-29
- Extends: [0100](0100-secret-ballot.md)

## Context
Nobody saw who voted how, but the running result was visible. Those who come later see who is winning and vote accordingly, or do not come at all.

## Decision
1. **The organizer may open a ballot with hidden votes.** Until the deadline only a commitment to the choice is in the network; the tag of the passport is attached to the commitment, so there is still one vote per passport and it cannot be switched.
2. **At the deadline the network announces the revealing**, and the voters' agents reveal the votes by themselves, each from a new one-time key.
3. **The result is final** when all have revealed or the time for it is over. The time is counted from the block that announces it.
4. **An unrevealed vote is not counted**, but the result says how many there are.

## Consequences
- The voter's agent must be on the network at least once in that time, so the organizer should give it a day rather than a minute.
- The number of voters is visible all along.

## Rejected
- Encrypting the votes for a group of keepers who open them together: if they agree among themselves, they see the result early and nobody notices.
