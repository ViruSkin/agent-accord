# 0076. On-site handover: the act and a meeting bound to its hash

- Status: accepted
- Date: 2026-12-14
- Extends: [0026](0026-meeting-over-near-channel.md) (meeting over the near channel), [0036](0036-domain-works.md)
  (staged works), [0075](0075-domain-telecom.md) (home internet)

## Context
A technician comes to the home: a plumber replaces a tap, a provider's technician runs a cable, an installer puts up an
air conditioner. The work is done in front of the client, and this is exactly where a photo is not enough: the picture
could have been taken in another flat, and a stage could be handed over "to the network" without coming at all. The
client's silence as acceptance does not work either: the client might simply not know that the stage was "handed over".

The core already has everything needed: a meeting proof over the near channel (ADR 0026) and the network's check that
the signature in a fact was made for the same `about` as the fact itself (spec 05, the `cosigned` condition). Home
internet is already connected this way (ADR 0075). What was missing was a general rule and a name.

## Decision
1. **On-site handover** is a stage or event of a deal that the contractor hands over only at a meeting with the client:
   - the contractor draws up an **act** (what was done, photo hashes, files) and shows it to the client — the agent
     fetches the act with a profile message;
   - the client's agent checks the act (files against digests) and confirms the meeting over the near channel **only for
     the hash of this act**, after the person's consent, as in ADR 0026;
   - the contractor writes the handover fact with `about` set to the act's hash and with the meeting proof (`cosign`).
     The network checks the client's signature and that `about` matches.
2. **The meeting is both handover and acceptance.** In the payment plan, the payout for such a stage is released by the
   condition `{ cosigned: { fact, by: contractor, with: client, near: true } }` or by the arbiter's ruling. There is no
   "silence after handover" path. A fact without a meeting does not hand over the stage: the stage's term keeps running,
   and when it is overdue the money goes back.
3. **The client does not let the contractor in or does not sign** — a dispute before the arbiter, with the act and
   photos as arguments. A person is not obliged to sign what they disagree with: refusal on the device is `refuse`.
4. **Where it applies:**
   - contract works (`works/v0`): an estimate stage with `on_site: true` (plumber, electrician, installation);
   - home internet (`telecom/v0`): the `activated` fact for the connection act;
   - handover and return in rental and check-in to housing already follow the same rule (act + meeting).

## Consequences
- The core does not change: this is a rule of profiles on top of `cosigned` and the near channel.
- Remote work is still handed over by an act with files and accepted by the client's fact or by silence.
- Deferred: on-site handover without the client (a country house, an office) — confirmation by the client's authorised
  person.
