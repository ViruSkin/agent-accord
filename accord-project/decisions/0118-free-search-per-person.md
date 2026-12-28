# 0118. The free share of search is for a person, not for a key

- Status: accepted
- Date: 2026-12-28
- Extends: [0055](0055-search-subscription.md), [0100](0100-secret-ballot.md)

## Context
An indexer gives a few searches an hour for free. A new key costs nothing, so a quota per key limits no one, and one limit for everybody lets a
single program use up everyone's share. Asking for a passport would tell the indexer who searches for what.

## Decision
A person proves "my passport is in the network's list" with a tag that is the same for this indexer and this hour, whatever key is used. The
circuit is the one ballots and reviews already use. For the tag the indexer issues an ordinary search pass to a one-time key, until the end of the
hour. A second request in the hour is refused.

Those who show no passport may have a small common share. It is counted apart, and using it up does not affect people with a passport.

## Consequences
- The indexer sees neither the person nor a link between hours; with its own did the agent does not search at all any more once it has a pass.
- One proof an hour for the agent, one check for the indexer; the tag is compared before the check.
