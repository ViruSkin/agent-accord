# 0005. Data schemas are set by the indexer

- Status: accepted
- Date: 2026-11-23

## Context

Indexers differ, and each has its own data. A single schema "for all spheres" cannot be kept
in the core: the core knows nothing about spheres. Still, the shop and the agent need a clear
standard so that the data fits in the same way.

## Decision

1. **Each indexer publishes its own schemas.** A schema is a record signed by the
   indexer. Its identifier is a hash, and it has a version.
2. A schema describes:
   - fields and data types, units of measurement;
   - required fields;
   - which fields can be searched and filtered on;
   - **variant axes** — which attributes define variants (size, color…);
   - the indexer's terms — what it accepts and under which rules.
3. **The shop requests the schema from the indexer**, maps its data to it and
   publishes records in **its own** journal with a reference to the schema hash. The data stays with
   the shop; the indexer has copies.
4. **The agent gets the schema from the indexer** and builds queries by it.
5. **The protocol standardizes not the schemas themselves but the language for describing them** (the meta-schema) and
   the way to obtain them. So any schema of any indexer can be parsed
   by a program.
6. An indexer MAY reuse another's schema (refer to its hash). This way common
   schemas will emerge on their own, without a central registry.

## Consequences

- A shop registered with several indexers publishes data under
  several schemas, or under one common schema if the indexers share it.
- The sphere profile in the protocol becomes narrower: it describes the **deal** (roles, fulfillment
  facts, settlement), while catalog data is described by the indexer.
- The description of `commerce` in the protocol is an example schema for a product indexer, not
  a mandatory standard.
