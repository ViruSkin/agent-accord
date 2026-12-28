# Example: a rental indexer (schema `rental`)

A catalog of owners (rental companies and private owners) and their vehicles: driving license category, price per day, deposit, where to pick up.
Only the owner knows the free dates — booking goes through a quote (profile `rental/v0`, ADR 0013).

```bash
bun run cli init --data data/rental --schema examples/rental-indexer/schema.json --accreditor <did>=<url> --require organization,person --claims '' --chain <network did>=<validators>
```
