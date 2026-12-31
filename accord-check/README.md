# accord-check

Checks a live participant against the [specification](../accord-protocol/README.md). It does not matter in what language the participant is written or on what framework: the
checker comes to it as a stranger and looks at how it answers.

```bash
bun install
bun src/cli.ts participant http://127.0.0.1:7400     # a shop, an indexer, a verifier: whoever has an address
bun src/cli.ts agent                                 # an agent: it comes to the checker itself
bun src/cli.ts explain message.json                  # one object: what it is, why it does not pass, which bytes are signed
```

The exit code is 0 if nothing that the specification calls MUST has failed. `--json` gives the results as data. Every failure names the section of the specification.

## A participant with an address
What is checked:

| Group | What |
|---|---|
| Card | Served, signed by its did, names the right endpoints |
| Messages | Refuses forged, expired, foreign, oversized and repeated messages and messages in early data; accepts only a full hybrid signature; errors are signed and do not say `internal` |
| Journal | Served in parts from any place; every record is signed, the chain has no gaps; private records show only their place |
| Subscription | The history comes at once and refers to the request; forged subscriptions are refused |
| Passport | Presented on request; with `--accreditor <link>` — issued by a verifier accredited there, not revoked, belongs to this participant |
| Quotes and offers | With `--quote <file>` (the body of a request it answers): the quote is signed and addressed to us; it does not sign an offer with changed terms, with somebody else's quote, without its quote, expired |
| Search | An indexer: with `--search <file>` (a query): the results are signed, complete and match |

What cannot be checked without more information is shown as "not checked", never as passed.

## An agent
An agent has no address of its own, so the checker opens one and the agent writes to it with ordinary envelopes:

1. `check.start` `{}` → `check.cases` `{ cases: [{ id, kind }] }`, in random order;
2. for every case `check.case` `{ case: id }` → an answer. Some are honest, some are forged: a changed body, one of the two signatures wrong, another author, an answer to another message, a journal with a gap;
3. `check.verdict` `{ accepted: [ids] }` — which answers the agent took for true → `check.result` `{ passed, checked, wrong: [{ name, section, problem }] }`.

For `kind: "journal"` the answer is `accord.log.records`, and the agent also checks the journal in it: the chain, and that its author is the checker.

## What it does not prove
Passing means that the participant speaks the protocol and is not taken in by simple forgeries. It says nothing about whether the shop is honest, whether its keys are kept safely,
or whether its deals follow the profile of a sphere. Signatures, canonical form, plans, blocks and proofs are covered by the [test vectors](../accord-protocol/test-vectors/README.md): run those first,
they need no network.

## Test
`bun test` — an honest participant conforms, a careless one is caught; an agent is judged by what it accepted.
