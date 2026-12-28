# 0090. Meeting without connectivity: a near channel token with no lifetime

- Status: accepted
- Date: 2026-12-16
- Extends: [0026](0026-meeting-over-near-channel.md)

## Context
A meeting proof lived for 5 minutes: the network did not accept an older token. The term protected against a token
signed in advance and passed to anyone — as a string or a picture. With the near channel (ADR 0026) the token is signed
in response to a fresh challenge from the other side and carries its key (`challenge`, `peer`): it cannot be signed in
advance, and it is good only for that side. A term adds nothing to such a token but gets in the way: a courier in a
basement, a market stall with no connectivity, a car out of town do not manage to send the fact within 5 minutes, and a
meeting that did happen does not count.

## Decision
1. **A near channel token has no term.** The network accepts it if `at` is not earlier than the locking of the deal
   (minus a minute for clock drift) and not later than the network's time plus a minute. A token without a challenge
   lives 5 minutes, as before.
2. **The meeting takes place entirely between devices.** The challenge, the ping-pong round and the token do not need
   the network. A device without connectivity keeps the token and sends the fact on the first connection.
3. **Deadlines go by the arrival of the fact.** The network evaluates plan conditions by block time. A fact that arrives
   after the deadline does not undo the deadline: if the plan says "late — compensation" and the courier was offline
   longer than the deadline, the compensation has already been paid. A meeting without connectivity suits cases where
   the deadlines are longer than the usual time offline.

## Consequences
- Undoing an already triggered deadline by the meeting time in the token is a separate question: the time in the token
  was signed by a party to whom the deadline is favourable or unfavourable, and the network would have to recalculate
  the past. Deferred.
- This does not solve entry without connectivity at a turnstile (ADR 0027): the question there is not the term but who
  owns the document now.

## Rejected
- Extending the term for all tokens: a picture token would again become fit for forwarding.
