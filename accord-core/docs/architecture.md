# accord-core architecture

## Stack
TypeScript + Bun; libraries and formats — ADR 0007 in `accord-project`.

## Extension interfaces
The core defines the interfaces; participants and spheres implement them:

- **SettlementAdapter** — settlement mode. The first is escrow in the Accord Network (in the concept,
  the simulator `accord-ledger`), then a bank.
- **Channel** — communication channel: HTTP API, WebSocket.
- **Storage** — storage of a participant's journal.
- **SchemaSource** — getting indexers' schemas.
- **DomainProfile** — the roles, obligations and fulfillment facts of a sphere.
- **TrustRoots** — the list of trusted accreditors (in the concept — one, in the role of
  the state).
- **ReputationPolicy** — the agent's local reputation formula.

## End-to-end scenario of the concept
Each participant is a separate process from its own repository: accreditor, verifier,
indexer, shop node, carrier node, agent, ledger simulator.
Scenario: passports → shop registration → search → three-party agreement →
escrow → fulfillment facts → payout. This scenario is the main integration test.
