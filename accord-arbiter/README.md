# accord-arbiter — the Accord arbiter framework

An arbiter resolves a dispute under an agreement. It is named in the agreement in advance and signs
an acceptance like any party. An arbiter is an organization, so it is built on the node framework
(`accord-node`): journal, passport, deals, a subscription to the Accord Network.

Specification: `accord-protocol/spec/06-arbitration.md`.

## Accreditation
1. `accord-node chain --data <arbiter folder> --url <network node> --id <network name>` — connect to the network.
2. `cli apply-accreditation --accreditor <did>=<url> --stake <amount> --currency RUB --name <name>` —
   a stake in favor of the accreditor (an open network transaction `stake.lock`) and an application. The accreditor
   sees the stake over its subscription to the network.
3. `cli accreditation-wait` — the decision arrives by itself.

## How it is chosen
An arbiter is optional, if the parties want one. Each party states which arbiters it accepts. The specific one
is drawn **by lot** from the common ones: a hash of the deal data, so nobody can pick a convenient one.
If there are no common ones, the deal goes without an arbiter (if nobody requires one), and a dispute is closed
by an amicable settlement.

## Fee
The arbiter sets a **tariff by brackets** of the deal amount: "up to this amount, this fee"
(`init --bracket 100000:2000 --bracket 1000000:15000 --bracket :80000`, an empty amount means no
limit). Each limit is at least twice the previous one (ADR 0024). In the quote the fee is
**open**, while the deal amount is sealed for the buyer. The fee is the same for the whole bracket, so it reveals
only the range of the amount, not the amount itself. The arbiter does not take a deal above the last limit. Each party sets a cap
`max`. An arbiter is suitable if its fee is no more than the caps of all parties. Any party can check this
without knowing the deal amount. An arbiter that is too expensive gets no cases.

The fee is entered in the agreement in advance. If there is no dispute, the payout to the arbiter is canceled. The performing parties
(in commerce, the shop and the carrier) make a guarantee deposit equal to the fee right away; in a dispute
the one who opened it makes a deposit too. In the ruling, `--forfeit` says whose deposit to withhold: the loser pays,
the others' deposits are returned.

The bracket is visible to all parties: it tells the range of the deal amount. The wider the bracket, the less is visible.

## How it works
1. **Agreeing to be the arbiter** — only if in the payment plan every payout can be released by the arbiter's ruling,
   among other things. Otherwise the ruling would change nothing.
2. **A case is opened** by a party's statement (`arbiter.dispute`) or by a dispute fact in the network.
   The parties send explanations (`arbiter.evidence`); outsiders are not admitted to the case.
   The arbiter receives all signed facts of the deal from the network by subscription.
3. **The ruling** is a fact `ruling` from the role `arbiter`: how much to pay each role. The amounts in
   the network are hashes, and their openings are encrypted for the parties. The network applies the ruling at once, and the parties
   claim their lines themselves. The ruling is final.
4. The parties follow the case through the stream `arbiter.watch` and learn of the ruling and payouts from the network.

## Insured event
If the deal has an insurer, the ruling can state `indemnity` — an indemnity to the
insured from the insurer's deposit
(`rule <id> --pay seller=0,carrier=0,indemnity=<amount> --forfeit carrier`). The insurer cannot
be the arbiter in the same deal.

## Running
```bash
bun install
bun run cli init --public-url http://127.0.0.1:7800 --name "Arbitration Court No. 1" --bracket 100000:2000 --bracket 1000000:15000 --bracket 10000000:80000 --bracket :200000 --currency RUB
(cd ../accord-node && bun run cli chain --data ../accord-arbiter/data --url http://127.0.0.1:7600 --id accord-local)
bun run cli serve --port 7800
bun run cli cases
bun run cli show <deal-id>
bun run cli rule <deal-id> --pay seller=100000,carrier=0 --forfeit seller --reason "…"
bun test
```

## Deferred
- Deadlines for the parties' statement and response.
- Appeal.
- Access to private data of the deal.
- Finding arbiters through an indexer.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from the contributors.
