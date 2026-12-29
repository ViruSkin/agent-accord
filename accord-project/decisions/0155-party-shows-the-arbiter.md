# 0155. A party shows the arbiter what is sealed

- Status: accepted
- Date: 2026-12-29
- Extends: [0122](0122-arbiter-drawn-after-dispute.md), [0148](0148-principal-is-told.md)

## Context
Goods, prices and addresses are sealed in a deal. The arbiter is drawn only after the dispute, so nothing in the deal is sealed for it. The specification said that a party gives the arbiter the content
key of the part the dispute is about, but there was no message for it: the arbiter judged a deal whose contents it did not see.

## Decision
1. **A party shows a part with a piece of evidence**: `arbiter.evidence` with `data.opened` — the content keys by their `commit`, sealed for the arbiter alone.
2. **The arbiter opens the part in the signed deal itself.** The commitment proves that this is what all sides have signed: nobody can show another price.
3. **The person chooses what to show**, part by part, and confirms it. The other parties see in the case that something was shown, but not what.
4. **Whoever acts for a side can show what they can open**: a principal, a member of a joint purse.

## Consequences
- A part shown once is open to the arbiter for the rest of the case; it cannot be taken back.
- What nobody shows the arbiter does not know. It may ask for it, and take silence into account.

## Rejected
- Everything sealed for all the arbiters of the lot from the beginning: they would learn the contents of every deal, though most never have a dispute.
