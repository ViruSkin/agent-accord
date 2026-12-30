# 0163. One person — one entry on the network's roll

- Status: accepted
- Date: 2026-12-30
- Extends: [0057](0057-one-person-one-vote.md), [0100](0100-secret-ballot.md), [0067](0067-blind-anchor.md)

## Context
The network counted passports. A person may have several: from different verifiers, for different keys. Votes, reviews and the free share of search are about people.

## Decision
1. **The passport says which person it is about** by a reputation anchor of the sphere `network` (`anchor_network`): one document issued once in a lifetime — one anchor, whoever has checked it. Nobody learns the number.
2. **The network keeps a roll of people** next to the list of passports: one entry for an anchor. A new passport of the same person takes the place of the former one.
3. **Ballots, reviews and the free share of search count by the roll.** Limits of operations stay by passports, and a passport without the anchor still gives them.
4. **The voters of a ballot are the roll as it was when the ballot was opened.** Whoever comes later does not vote in it.
5. **A new secret counts 30 days after the former one began to.** The tags are made from the secret, so with a new one a person would be counted again. A new passport for the same key keeps the secret and nothing waits.
6. **Putting people on the roll is a role of its own**, `people`: a network gives it to verifiers that take the anchor from one and the same accreditor.

## Consequences
- The anchor is visible in the operation of enrolling, and with it that two keys of one person are one person's. What the person does later is not linked to it.
- Whoever has lost their key gets a vote back after the wait; money and deals do not wait.
- A person with documents of two countries has two anchors. Only an agreement between the countries' registries can join them.
- A verifier with the role `people` is trusted not to put in a person that does not exist or somebody else's anchor. Both are proven by the passport it has signed.
- The agent now shows the network only the limit and the anchor from the passport.

## Rejected
- A tag made from the document itself: whoever knows the anchor would see how the person votes.
- Letting only one verifier issue passports: a center.
