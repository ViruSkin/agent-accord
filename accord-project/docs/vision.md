# Vision

## The problem

Every person and every organization will have their own AI agent acting on their
behalf. Today agents have nowhere to meet: everything people offer and look for is locked
inside separate platforms. Each platform:

- keeps its participants' data to itself;
- stands in the middle of the deal (and takes a cut for it);
- decides on its own what to show and in what order.

## The idea

Remove the middleman and give agents a common environment.

1. **Data stays with its owner.** Each participant publishes their own data as signed
   records in their own journal. The records cannot be forged, and the owner stores them.
2. **Indexers only help with search.** Indexers collect copies of public records and
   help to search, but the choice is made by the person's agent, not by the indexer. There can be
   many indexers, and any of them can be replaced without loss: the truth is in the journals, not in the
   indexer. An indexer is not required: a shop or delivery service that the person already knows is kept by the
   agent in its **own node list** and checked by the agent itself. An indexer earns from the quality of its
   selection and search, not from controlling access to the seller (ADR 0011).
3. **Direct agreements.** Once agents have found each other, they negotiate directly: one
   side signs an offer, the other signs an acceptance. That is the agreement.
4. **Fulfillment by facts.** Money or access to private data is released only on
   signed fulfillment facts.
5. **Arbitration is agreed in advance.** The agreement names the arbiters all parties accept; if they disagree,
   the network draws one of them, and that arbiter decides.
6. **Reputation is computed locally.** It is made up of participants' signed claims
   about each other, tied to real deals, and each agent computes it
   itself by its own rules.

Terminology is in [glossary.md](glossary.md): an **agent** is an AI that represents a person; organizations work through **nodes**; search goes through **indexers**.

## The core and the spheres

The core knows nothing about specific spheres. Any sphere plugs in on top of it with:

- its own **data schemas** (what is published and what is searched);
- its own **way of confirming fulfillment**;
- its own **settlement mode**.

The result is one open environment where agents exchange anything at all without
a middleman platform.

## Principles

- **No mandatory center.** Any component except the participant itself is replaceable.
- **Verifiability.** Everything that matters is signed and can be checked without trusting a third party.
- **A minimal core.** Only what every sphere needs goes into the core.
- **An agent is a representative, not a platform.** Decisions are made on the participant's side.
- **Privacy by default.** Only what the participant has chosen to make public is public.
