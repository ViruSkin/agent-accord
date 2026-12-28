# accord-issuer — Accord issuer framework

An issuer is a bank that issues an Accord currency (¤THB, ¤RUB) one to one against the national currency and redeems it back.
This framework adds **client accounts** to the issuer. The client pays from the account at the moment of a deal and cashes
payouts out to the account. There is no separate "bank payment" mode: settlement always goes through the network's escrow, and
the bank only mints and redeems.

Specification: `accord-protocol/spec/12-network.md` §Issuer account. Decision: `accord-project/decisions/0102-pay-from-issuer-account.md`.

## How it works
1. **Payment from the account** (`issuer.fund`). A party locks a payment or places a deposit, and the wallet does not have enough.
   It asks the bank to mint the missing amount. The bank debits the account and mints the amount into the client's shielded
   wallet (`shield.mint`). If the network does not accept the mint, the money returns to the account.
2. **Cash-out to the account** (`issuer.cashout`). The client redeems at the bank privately (`shield.redeem`): the network does
   not name the holder. The client presents the redemption secret to the bank, sealed for the bank's key. The bank checks the secret against the `claim`
   from the network, credits the account and marks `redeem.paid`. If the bank has not seen the redemption yet, it waits for it
   through the subscription to its own account, without polling.
3. **Failures.** Every operation is written to `operations.json` in the party's directory before money moves. If the answer of the
   network is unknown, the bank waits for the transaction's event or for the end of its validity period (`tx_ttl_ms`) and then looks
   at the network; an operation is never carried out twice. `debit` and `credit` of the books must be idempotent by `ref`.
4. **What the bank sees:** the client, the amount and the time. It does not see whom the client paid.

## API
- `new Issuer(party, accounts, { currencies, max_fund?, redemption_wait_ms?, tx_ttl_ms? })`. `party` is the issuer's party on the
  network (`Party` from `accord-chain`) with an issuer accreditation and a valid reserve. `accounts` is the bank's books
  (the `Accounts` interface: `debit`, `credit`, `has`).
- `issuerServe(issuer, port)` — the service: `issuer.fund` and `issuer.cashout` envelopes.
- `MemoryAccounts` — accounts in memory for examples and tests; `FileAccounts(file)` — the same in a file, for a service on
  a local network. A real bank plugs in its own books.
- The client side:
  - `payFromAccount(party, bank)` — whatever is missing for locks and deposits is minted from the account automatically;
  - `fundFromAccount(party, bank, amount, currency)` — mint from the account manually;
  - `cashOut(party, bank, amount, currency)` — cash out to the account.

  A person's agent does this through `agent.setBankAccount(bank)`, `agent.fundFromBank` and `agent.cashOut(amount, currency)`;
  an AI agent through the gateway: `accord_money`, `accord_bank_set`, `accord_bank_fund`, `accord_cash_out` (with the person's confirmation).

## Command line
```bash
bun run cli open <did> --data data --amount 1000000        # open an account or credit it
bun run cli serve --data data --keys <issuer keys> --chain http://127.0.0.1:7600 --chain-id accord-local --port 7920
bun run cli accounts --data data                           # accounts and balances
```
The service prints every balance change; with the core tap (`ACCORD_TAP_DIR`) it passes the change to the observer as a client
statement (`chain.bank`). The client uses `bank-set`, `bank-fund`, `cash-out` in the `accord-agent` command line.

## Checks
```bash
bun install
bun test        # payment from the account on a lock, cash-out of a payout to the account, refusals
```
The end-to-end scenario is `accord-e2e/test/bank.test.ts`: a purchase with an empty wallet straight from the account, and the
shop cashes out its revenue.

## License
[Apache 2.0](LICENSE).
