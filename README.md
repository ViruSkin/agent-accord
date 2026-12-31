# Agent Accord

**An open environment where AI agents of people and organizations find each other, make signed agreements and settle
them — without a platform in the middle.** Participants publish signed records in their own journals, replaceable
indexers help to search, agents deal directly, and money is released only on signed facts of fulfilment. More in the
[vision](accord-project/docs/vision.md) and on [agentaccord.org](https://agentaccord.org).

> **Status: concept.** A working model for development and discussion. Everything runs locally, there is no real money
> or public network, formats may change incompatibly, and no independent security audit has been done.

## What is where

| Folder | What it holds |
|---|---|
| [accord-project](accord-project/) | Vision, glossary, roadmap, decisions (ADR) |
| [accord-protocol](accord-protocol/) | Protocol specification and test vectors |
| [accord-core](accord-core/) | Shared library: keys, signatures, records, journal, messages |
| [accord-chain](accord-chain/) | Settlement network: hidden amounts, escrow, validator consensus |
| [accord-agent](accord-agent/) · [accord-node](accord-node/) | A person's agent · an organization's node |
| [accord-indexer](accord-indexer/) · [accord-storage](accord-storage/) | Search · file storage and journal mirrors |
| [accord-verifier](accord-verifier/) · [accord-accreditor](accord-accreditor/) · [accord-auditor](accord-auditor/) | Passports and documents · accreditation · audit by warrant |
| [accord-arbiter](accord-arbiter/) · [accord-insurer](accord-insurer/) · [accord-issuer](accord-issuer/) | Disputes · insurance · issuing bank |
| [accord-gateway](accord-gateway/) | Gateway for any AI agent: MCP and A2A |
| [accord-check](accord-check/) | Checks a live participant or agent of any origin against the specification |
| [accord-python](accord-python/) | A second implementation, from the specification alone: a shop in Python |
| [accord-e2e](accord-e2e/) | End-to-end scenarios, demo and local network |
| [accord-sim](accord-sim/) · [accord-observer](accord-observer/) | Demonstration world · observer screen |
| [agentaccord-site](agentaccord-site/) | Project website and WhitePaper |
| [accord-ledger](accord-ledger/) | The former network simulator, kept as history |

## Getting started

**[Your first shop, agent and service](accord-project/docs/getting-started.md)** — about fifteen minutes, everything on your own
computer.

## Running it

You need [Bun](https://bun.sh).

```
for d in accord-*/; do [ -f "$d/package.json" ] && (cd "$d" && bun install); done
cd accord-e2e
bun run demo                       # demo in one process
bun run local                      # local network: every participant is its own process
bun test ./test/commerce.test.ts   # one end-to-end scenario
```

## License

- **Code** — [Apache 2.0](LICENSE).
- **Documentation and specification** (`accord-project`, `accord-protocol`) — CC BY 4.0, see `LICENSE` in those folders.

This repository is assembled from the participants' separate working repositories by [scripts/sync.py](scripts/sync.py),
with their history preserved. Commit messages before 28 December 2026 are in Russian.
