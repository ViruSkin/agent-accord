# 0111. A subscription comes back after a break

- Status: accepted
- Date: 2026-12-28
- Relies on: the principle "events are delivered, not polled" (spec 10)

## Context

Everything in the network arrives by subscription: revoked passports, facts of a deal, orders, questions to the owner. Only
the subscription to the Accord Network came back after a break. The others went quiet until a restart, and nobody noticed: a
participant could go on trusting a revoked passport. A connection can also die silently, when neither side gets a close.

## Decision

1. **The subscriber reconnects by itself**: at once, then with a growing pause. A journal continues from its known head, so
   nothing is lost; an event subscription starts with the current state. This restores a connection, it does not poll.
2. **Silence is a break.** The serving side pings an idle connection; a subscriber that hears nothing for longer than the
   agreed time closes it and reconnects. The time is one deadline that every sign of life moves.
3. **A refusal is final.** If the other side answers with an error or sends something that fails verification, the
   subscriber does not insist.
4. **The view is stale while the connection is down.** Who relies on it says so: an indexer refuses to answer, and a car
   without a connection is not in search.
5. **Validators dial each other again** in the same way and catch up on missed blocks.

## Rejected

- **Periodically re-asking about state.** Between two checks there is a window, and it is the attacker's.
- **Leaving it to each participant.** Everyone would have to notice the same trap; it belongs to the core.
