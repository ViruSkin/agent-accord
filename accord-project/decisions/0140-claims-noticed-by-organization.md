# 0140. An organization notices a claim and answers it

- Status: accepted
- Date: 2026-12-29
- Extends: [0138](0138-claim-after-closing.md) (claims)

## Context
A claim that is left without an answer is ruled on without the organization, and everybody sees it as unpaid. The node received claims, but only code could see and answer them: an organization would lose simply because nobody had looked.

## Decision
1. **Every node service says aloud that a claim has come**, whatever sphere it is in: at once, and again after a restart while it is unanswered.
2. **One reminder** a day before the deadline (or when half the time has passed, if the time is short). It is a single trigger at a known moment, not a periodic check.
3. **A list of claims with their state**: to answer, late, answered, won, lost, lost and unpaid, expired.
4. **The operator answers from the command line, the running node acts.** The command is a message to the node signed by the node's own key. The wallet stays in one process, so a deposit is not made twice from two places.

## Consequences
- An organization's own programs use the same `node.claims`: `on` gives `new` and `reminder`.
- Whether to argue, to pay or to be silent is decided by the organization. The node does not answer by itself.
- People who sell to people receive claims in their gateway: [0141](0141-claims-against-a-person.md).
