# 0174. A checker for other people's participants

- Status: accepted
- Date: 2026-12-31

## Context
Agent Accord is a standard: a shop or an agent may be written by anybody in any language. There were the specification and the test vectors, which check functions. Nobody could tell a developer whether
their running program behaves as it must: refuses a repeated message, notices that one of the two signatures is wrong, does not sign somebody else's quote.

## Decision
1. **A separate repository, `accord-check`**: a program that talks to a live participant only through the protocol. It knows nothing about how the participant is made.
2. **It names the section of the specification** for every failure and keeps MUST apart from SHOULD. What it could not check it calls "not checked".
3. **An agent comes to the checker itself**, because it has no address: it gets honest and forged answers in random order and says which it took for true.
4. **One list of forgeries** goes both ways: as requests to a participant and as answers to an agent.
5. Spheres are not checked: the developer gives the body of a request that the participant answers, and the checker looks at the quote and at offers that must not be signed.

## Consequences
- Our own participants are checked in the same way as others. The first run found that ours did not refuse messages in early data (spec 10 §Channels); corrected.
- The checker is built on `accord-core`. A mistake in the core and the checker at once would go unnoticed: an implementation in another language is the way to find it.

## Rejected
- A certificate of conformity: nobody in the network needs anyone's permission, and a passed check today says nothing about the program running tomorrow.
