# accord-ledger — a simulator of the Accord settlement network

In an ideal world this is the Accord Network itself (ADR 0004). In the concept it is one process with the same
interface. **The money is not real**: the operator issues it with the `mint` command.

Specification: `accord-protocol/spec/05-fulfillment-and-settlement.md`.

## What it can do
- **Accounts:** balances by currency, transfers.
- **Escrow under an agreement.** The payer locks an amount. The ledger checks that the agreement is
  fully concluded, that the payment plan names this ledger, and that it is the payer who locks.
- **Fulfillment facts** from the parties, with the signature and role checked.
- **Payouts and refunds** by the plan: by facts — at once when the fact arrives; by deadlines —
  with a **one-shot trigger exactly at the deadline**. After every event the ledger finds
  the nearest deadline and sets one trigger for it. There is no polling. A payout is final, the remainder
  is returned to the payer.
- **Sending changes to the parties** over WebSocket (`ledger.subscribe` → `ledger.update`):
  the lock, every fact (the signed original), payouts, refund, closing — at the moment of the
  event. An outsider gets nothing.
- Only the parties to the agreement see the state of the escrow.

## Running
```bash
bun install
bun run cli init
bun run cli serve --port 7600
bun run cli mint <did> 1000000 --currency RUB     # ₽10,000 in kopecks
bun run cli escrows
bun run cli show <id>
bun test
```

## License
[Apache 2.0](LICENSE): free to use, change and adopt, including in commercial and government
systems; the license includes a patent grant from the contributors.
