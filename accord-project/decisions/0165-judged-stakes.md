# 0165. A stake is taken by judges

- Status: accepted
- Date: 2026-12-30
- Extends: [0006](0006-verifiers-and-accreditation.md), [0160](0160-court-annuls-a-document.md)

## Context
An arbiter's stake was taken by its accreditor alone: it accused, decided and received the money. A verifier had no stake at all, only a line in the record.

## Decision
1. **A stake names its judges when it is locked**: who they are, how many votes take it (more than a half), the time for an answer, for the votes and for the return. Neither the owner nor the beneficiary can be a judge.
2. **The accreditor or a judge accuses**: how much, for what, and who has suffered. The accused answers. Then the judges vote, all of it openly on the network.
3. **The money goes to whoever has suffered**, not to the accreditor.
4. **Nobody lets the stake go in a hurry.** Whoever asks for the return waits for the agreed time, and an open accusation is judged first.
5. **Silence takes nothing.** If the judges do not gather enough votes in time, the accusation lapses.
6. **Verifiers have a stake too**, if the accreditor requires it. The record of the accreditation names the stake and its judges.
7. **An accreditation without its stake ends by itself**: the accreditor hears of it from the network and revokes it at once.
8. A stake without judges works as before. A validator's stake is taken by the proof of double voting, without a vote.

## Consequences
- The judges are the accreditor's choice, visible to everybody in advance: courts, other accreditors, arbiters. Whom to trust as an accreditor is decided with that in view.
- The text of an accusation and of the answer is public for ever: it MUST NOT hold personal data.
- An applicant who was refused gets the stake back only after the time for the return: the network does not know that it has not worked.

## Rejected
- Judges drawn from all arbiters: they would judge a competitor.
- Taking the stake automatically after some number of appealed rulings: a mistake is not a violation.
