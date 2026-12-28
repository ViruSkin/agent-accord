# Example: an accreditor in the role of the state

It accredits both verifiers and arbiters. An operator reviews every application:
`bun run cli applications`, `approve <id>`, `reject <id> --reason …`.

The rule at the moment of application: if a verifier gave no contact for complaints (`contact`), the application
is rejected at once. The framework checks an arbiter's stake: `cli arbiters --chain … --chain-id … --min-stake …`.

```
bun examples/state/service.ts --data data/state --port 7100
```
