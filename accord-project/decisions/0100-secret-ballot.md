# 0100. Secret ballot

- Status: accepted
- Date: 2026-12-17
- Extends: [0057](0057-person-vote.md) (a person's vote), [0060](0060-person-circuit.md) (person tag circuit)

## Context
People and organizations need to decide together: residents of a building, participants in a project, shareholders. A
vote must be secret, one per person, and counted without trusting the organizer. The network can already prove "my
passport is in the list" anonymously and give one tag per passport in a scope (the person tag for reviews).

## Decision
1. A ballot is network state: `vote.open` with a question, options and a deadline.
2. A vote is `vote.cast` from a one-time key with a passport tag from the `person` circuit: the scope is the ballot, the
   message is the ballot and the choice. The network rejects a repeated tag; who voted is not visible.
3. The result comes at the deadline by a one-shot trigger of the network, as an event to all subscribers.
4. Agent: `enrollPassport`, `openBallot`, `vote`, `ballot`, `onBallotClosed`; gateway: `accord_ballot_open`,
   `accord_ballot`, `accord_vote` with the person's confirmation.

## Consequences
- There is no new cryptography: the `person` circuit is the same as for the person tag.
- Interim votes are visible at once, which can influence voters; votes hidden until the deadline are deferred.
- The electorate is the network's whole anonymous list; restricting it (by passport claims, by holding securities) is
  deferred.
