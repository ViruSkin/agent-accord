# Example: accreditation of arbiters by stake

There is no operator. An arbiter locks a stake in our favor. The framework sees the stake in the Accord Network (`stake.lock`) and checks
the minimum amount, and if everything is in order, the arbiter is accredited at once for 90 days.

The arbiter's liability is the stake itself: for bias the accreditation is revoked and the stake
is slashed (`cli revoke <did> --reason … --slash`). This accreditor does not accept verifiers.

```
bun run cli init --data data/stake-only
bun run cli arbiters --data data/stake-only --chain <network did>=<node url> --chain-id accord-local --min-stake 500000
bun examples/stake-only/service.ts --data data/stake-only --port 7101
```
