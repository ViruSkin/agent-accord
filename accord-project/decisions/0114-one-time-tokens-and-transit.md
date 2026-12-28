# 0114. One-time blind tokens and the "city transport" sphere

- Status: accepted
- Date: 2026-12-28
- Extends: [0067](0067-blind-anchor.md), [0066](0066-unlinkable-search-payment.md)

## Context
A travel card or a bank card at the gate writes down a person's whole life: where they live, where they work, whom they visit. That is
the price of a convenient thing — a daily maximum, "the more you ride, the less each ride costs". It has to be counted over
all the rides of one person, usually over several operators, so everybody collects everything.

A one-time key for the day (as with search, ADR 0066) hides the name, but not the route: the rides of a day stay linked, and
"left here in the morning, came back in the evening" gives a person away without a name.

## Decision
1. **One-time blind tokens are a mechanism of the core.** The issuer gives a batch without seeing the tokens, later recognizes any of them
   and cannot tell whom it gave it to. This is a VOPRF (RFC 9497), the same family as the reputation anchor. The issuer proves
   that the whole batch is made with its published key: a separate key for one person is noticed at once.
2. **The "city transport" sphere, profile `transit/v0`.** Roles: passenger, city network, arbiter; the operators (metro, buses) collect
   tokens. In the morning the daily maximum is locked and a batch of tokens is issued; one ride — one token at any operator's gate;
   in the evening the unused ones go back.
3. **The bill is `min(day_max, fare × used)`**, where used = issued − returned. Both sides work it out; the agent accepts only its own
   number. Everything happens by itself at the end of the day.
4. **The operators share the money by the tokens collected**; the counts are published, everybody compares them with their own.

## Post-quantum security
Blinding hides a token unconditionally: a quantum computer will not link the rides, not even afterwards. Forging tokens rests on the
discrete logarithm, but a day's key lives one day, and forged tokens are seen when the day is shared. There are no blind signatures of an
acceptable kind on post-quantum foundations (ADR 0066); for short-lived small sums this is acceptable, for money and identity it is not.

## Consequences
- The city network knows that a person rode, say, three times that day, but not where or when. Whoever wants to hide that too
  buys the day with a one-time identity (ADR 0066).
- A gate needs a connection: a token is marked as used by the city network, otherwise it would work at two gates.
- The time of a ride and the time of buying the day can still be compared; buying in advance is left to the agent.
- Deferred: a fare by distance or time, free transfers, a weekly or monthly maximum, discounts by document, gates without a
  connection.
