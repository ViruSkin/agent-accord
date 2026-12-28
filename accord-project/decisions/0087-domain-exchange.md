# 0087. The "currency exchange" sphere: two currencies in one deal, both payouts at once

- Status: accepted as a direction
- Date: 2026-12-16
- Extends: [0009](0009-accord-money-issuers.md) (shielded escrow), [0083](0083-foreclosure.md) (the `deposited`
  condition)
- Amended: 2026-12-16 — the client's confirmation was replaced by a hidden deposit condition checked by the network
  (items 5–7)

## Context
Exchanging one currency for another today always raises the question of who gives first:
- an exchanger at a window takes cash and counts out its own, but a transfer "at the rate" between people or with a
  service goes in steps: one transferred, the other must transfer in return — and did not, or transferred less or in
  another currency;
- the rate in the listing is one thing, and at the moment of exchange another: the fee is hidden in the rate and in a
  "transaction fee";
- so people exchange only where they trust, and pay for that trust with the spread.

In the Accord network every national currency has its own Accord currency (¤THB, ¤RUB, ¤EUR) from issuers. Exchanging
one for another means giving one and receiving the other in a single transaction, without a step at which one side has
already given and the other has not yet.

## Decision
1. **The "currency exchange" sphere, profile `exchange/v0`** (`accord-protocol/spec/domains/exchange`). Roles:
   **client** (a person through an agent, or an organization; the payer) and **exchanger** (an organization with the
   `fx_license` claim from a registry). **There is no arbiter**: there is nothing to dispute — the network checks the
   outcome.

2. **The catalogue has pairs without a rate.** The exchanger publishes an `exchange.desk` card and `exchange.pair`
   pairs: the client's currency, the exchanger's currency, amount limits. The rate changes more often than it makes
   sense to write to the journal: it is only in the quote, with a term.

3. **A quote** for the client's amount: both amounts (`give`, `get`), the rate `rate_e6`
   (`get = ⌊give × rate_e6 / 10⁶⌋`), the deposit deadline `deposit_ms`, the hidden condition's salt `salt`, the
   exchanger's passport with `fx_license`, the deal key and the address. The exchanger's fee is only in the rate: there
   are no other lines. The exchanger holds the amount to be paid out against the quote: it does not quote more than it
   has in the payout currency.

4. **One deal, two currencies.** An escrow line keeps its currency inside its hash, and the network does not see it. So
   in one deal the client locks a line to the exchanger in their currency, and the exchanger puts in, as a deposit, a
   line to the client in its own. The exchanger checks its line by the opening; the client's line is checked by the
   network (item 5).

5. **The hidden deposit condition is in the network core.** A line keeps its currency inside the hash, so the network
   cannot check "the deposit is in the right currency and no less than the right amount" from open data, and opening it
   would show the network who exchanged what. So the deposit proof (the `lock` circuit) got one more public value, the
   **hidden condition** `cond = H(min, currency, salt)`. If it is not zero, the proof shows that the deposit lines are
   in this currency and their sum is no less than `min`; the network does not see `min`, the currency or the salt. The
   plan condition `{ deposited: { by, min, commit } }` counts only deposits whose `cond` equals `commit`. This is a
   general mechanism of the core (spec 05, spec 12): any sphere can use it where a party's deposit must be in a certain
   currency and amount and the network must not know them.

6. **The exchange plan: both payouts on the exchanger's deposit.**
   ```
   done = deposited { by: exchanger, min: 1, commit: H(get.amount, get.currency, salt) }
   0 → to the exchanger (client's line)      release: done
   1 → to the client (exchanger's deposit)   release: done
   refund_all: deadline deposit_ms and not done
   ```
   The exchanger gives the salt in the quote; the plan computes the hash from the quote, and each party checks it for
   itself. The order:
   1. the client locks their line;
   2. the exchanger checks the opening of its line (currency and amount as in the quote) and puts in the deposit with a
      proof of the condition;
   3. the network accepts the deposit and at once marks both lines for payout, with no action by the client.

   If there is no deposit meeting the condition by the deadline, each gets back what they put in. A proof of this
   condition cannot be built for a deposit that is smaller or in another currency, and without the proof the deposit
   does not meet the condition: the network returns it.

7. **Only the exchanger has a window of choice.** After locking there is nothing for the client to do: the exchange
   happens as soon as the deposit arrives. The exchanger may not put in the deposit (the rate moved); the client loses
   only time. So the deposit deadline is short (minutes), and the exchanger puts it in as soon as it sees the payment.

8. **Restart.** The exchanger tolerates a replay of events (ADR 0084 item 12): after connecting to the network it sees
   from the snapshot a payment that came in its absence and puts in the deposit if it is not there yet.

## Consequences
- An exchange between an organization and a person needs no trust and no custodian in the middle: each side's money
  stays with it until the moment both payouts are released by a single condition.
- The exchanger's fee is fully visible before the deal: it is the difference in the rate.
- The network does not know which currencies were exchanged or at what rate: the plan has neither currencies nor
  amounts, only the hash of the condition.
- The network changes: the lock proof has a new public value `cond` (without it, zero, and everything is as before).

## Deferred
- Exchange between people (a listing on the board), exchange through a third currency, partial execution of an order.
- A rate tied to a published source (a signed rate from an issuer or an exchange).
