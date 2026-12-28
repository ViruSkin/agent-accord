# 0131. The assembly replaces a purse: whoever goes no longer sees the money

- Status: accepted
- Date: 2026-12-28
- Extends: [0130](0130-common-house.md) (assembly), [0127](0127-joint-purse.md) (joint purse)

## Context
Members of a purse share a secret that shows its money. Whoever leaves an assembly (a flat is sold) lost the vote but still saw the amounts. In a family the rest of the money moves to a new purse by
the votes of those who stay. An assembly has many members, and collecting their votes for every payment of the move, or trusting a few of them with all the money, does not suit it.

## Decision
1. **One vote for everything.** A motion that lets somebody go names a new purse, opened in advance with the new members and rules. When it is adopted the network itself replaces the former purse
   in the same block: from then on its money can go only to the new one.
2. **The address is checked by the network, not by people.** The proof shows that the whole amount goes to the owner the network has computed for the new purse. So one member is enough to
   carry the money, and none can send it elsewhere.
3. **Nobody has to trust the one who carries.** The new note is fixed by the notes spent, so every member computes it independently of what the sender has written. The same now applies to merging a purse's own notes.
4. **Those who go vote too, but do not get the new secret.** The agents of those who stay check that the secret shown really opens the new purse before asking the person.
5. **Refunds follow.** What comes back to the former purse from earlier deals goes on to the new one.
6. **A right that has been used stays used** in the new purse. The network recognizes it by its hidden limit, whoever may use it now.

## Consequences
- Agents of the members take turns: if the first is offline the next one carries the money. Nothing is polled.
- Moving takes one operation for every two notes; with many small contributions it goes on as the operation limits of the members allow.
- A motion that was not adopted leaves an empty purse on the network.
- Whoever goes keeps what they already know: the former account book.
