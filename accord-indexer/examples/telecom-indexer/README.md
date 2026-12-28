# Example: a telecom indexer (schema `telecom`)

Profile `telecom/v0` (`accord-protocol/spec/domains/telecom`, ADR 0075).

- `telecom.operator` — the operator's profile: country, kind (`mobile` — mobile service, eSIM only; `home` — home internet).
- `telecom.plan` (key — `code`): area, period in days, fee, speed (`down_mbps`, `up_mbps`), priority,
  guaranteed speed `min_down_mbps`, unlimited (`unlimited`), fair use threshold `fair_use_gb`.

The indexer does not check the operator's license: the subscriber's agent checks it by the passport in the quote. On arrival in another
country the agent searches for plans by area — and takes a local operator.
