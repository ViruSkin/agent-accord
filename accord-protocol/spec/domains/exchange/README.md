# Sphere "currency exchange" — profile exchange/v0

ADR 0087. Implementation: `accord-node/examples/exchange/` (exchanger), `accord-agent/examples/exchange/` (client),
registry — `accord-verifier/examples/fx-registry`, catalog — `accord-indexer/examples/exchange-indexer`,
scenarios — `accord-e2e/test/exchange.test.ts`.

## Roles
- `client` — the payer: gives its currency.
- `exchanger` — an organization with the claim `fx_license` from a registry: gives its currency as a deposit.

There is no arbiter: the network checks the outcome, there is nothing to dispute.

## Catalog
Schema `exchange`:
- `exchange.desk` — the exchanger's card;
- `exchange.pair` (key `pair`) — `give`, `get`, the limits of the client's amount `min`, `max`.

There is NO rate in the catalog: only in the quote.

## Quote
The request is `{ give: { amount, currency }, get: "currency" }`. The response contains:
- `give`, `get` — both amounts; `get.amount = ⌊give.amount × rate_e6 / 10⁶⌋`;
- `rate_e6` — the rate;
- `plan: { deposit_ms }` — the deadline for the exchanger's deposit, from the lock;
- `salt` — the salt of the hidden deposit condition;
- `hold` — the quote for which the exchanger holds the amount to be paid out;
- `credential` — the exchanger's passport with `legal_name`, `organization`, `fx_license`;
- `deal_key`, `pay_to`.

The exchanger MUST NOT quote more than it has in the payout currency less what is already held for quotes
and open deals.

The client's agent MUST check:
- the passport and `fx_license`;
- that the pair and the amount are those requested, and `get.amount` matches the rate;
- that `deposit_ms` is not greater than its limit (10 minutes in the example) and `salt` is not zero.

## Payment plan
```
commit = H([get.amount, asset(get.currency), salt], COND)          (spec 12 §Shielded escrow)
done   = deposited { by: exchanger, min: 1, commit }
payouts:
  0 → exchanger  (the client's line, currency give)     release: done
  1 → client     (from_deposit exchanger, currency get) release: done
refund_all: all: [ deadline deposit_ms, not done ]
```
The plan contains neither currencies nor amounts: only the hash of the condition.

## Procedure
1. The client locks payout 0 in its currency (`payment.currency = give.currency`).
2. The exchanger MUST check the opening of its line (currency and amount = `give`) and only then make the deposit —
   payout 1 in the currency `get` for the amount `get.amount` to the client (`pay_to.client` from the agreement) with a
   proof of the hidden condition (`cond = commit`).
3. The network marks both lines for payout at once. The client does not need to do anything.

A smaller deposit or one in another currency cannot be proven against this condition; without the proof the deposit does
not satisfy the condition, and at the deadline everything paid in is returned to each party.

## Facts
None.

## Restart
The exchanger tolerates repeated events (spec 05 §Network): from the snapshot after connecting it sees a payment that
arrived in its absence and makes the deposit if the deal does not yet have the exchanger's line.
