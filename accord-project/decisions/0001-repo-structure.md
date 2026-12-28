# 0001. Repository structure

- Status: accepted
- Date: 2026-11-23

## Context

The project contains three kinds of material that differ by nature: the project description (why and where to),
the normative protocol specification, and the participants' code. They change at different speeds and are
read by different audiences. The protocol must allow independent implementations.

## Decision

The working folder `accord/` (not a repository) contains separate git repositories:

- `accord-project` — project documentation and ADRs;
- `accord-protocol` — the protocol specification and schemas;
- `accord-participants` — implementation of the participants (agent, indexer, arbiter). *Later renamed to `accord-core`,
  see the addendum.*

At the start, sphere profiles live in `accord-protocol/spec/domains/`; as they grow, they are moved out
into separate repositories `accord-domain-<name>`.

## Addendum (2026-11-23)

The implementation is split by participant: **each kind of participant and each
piece of infrastructure lives in its own repository** (agent, node, indexer, verifier,
accreditor, the Accord network and so on). Shared code lives in the `accord-core` library (formerly
`accord-participants`). A repository
is created when its implementation begins. The plan of names is in `accord/CLAUDE.md`.

## Addendum 2 (2026-11-23): framework and examples

A participant repository is a **framework** (a library and a service), and concrete participants live
in `examples/` inside it. For example, `accord-node` holds the node framework, and
`accord-node/examples/shop` holds a concrete shop. Sphere specifics do not get into the
framework.

## Consequences

- The specification can be versioned and released separately from the code.
- Code refers to sections of the specification; divergences are visible.
- Version consistency between repositories has to be watched.

## Alternatives considered

- Monorepo — synchronization is simpler, but it mixes normative text with the implementation
  and hinders third-party implementations.
