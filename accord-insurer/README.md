# accord-insurer — the Accord insurer framework

For a premium, an insurer takes on the risk of a party to a deal. Its obligation is **secured by a
deposit**: as soon as the payment is locked, it deposits the full coverage into the shielded escrow.
The network pays the indemnity out of this deposit on a fact of an independent party — for example, on
an arbiter's ruling. So there is no need to check the insurer's solvency or to accredit it.
An insurer is an organization, built on the node framework (`accord-node`).

Specification: `accord-protocol/spec/06-arbitration.md` (insurer), `05` (payouts from a role's deposit).
Decision: `accord-project/decisions/0008-insurer-collateralized.md`.

An insurer of many people at once cannot lock everything. For it there is a **reserve behind promises** (spec 12, ADR 0169): the example
[examples/policy](examples/policy/policy-insurer.ts) insures things, homes and trips (profile insurance/v0, ADR 0170).

## How it works
1. **Quote** `{ coverage, insured }` → a premium under the tariff (a percentage of the coverage, from min to max),
   for no more than `max_coverage`. The coverage and the premium are sealed for the buyer, the insured
   (in commerce, the shop) and the insurer itself; the deal key and the payout address are open.
2. **Acceptance** — only if:
   - the agreement contains our quote, and the insured is a party to the deal;
   - the premium comes to us from the insured's deposit, in our currency;
   - the indemnity from our deposit goes only to the insured;
   - the indemnity is released by a fact of an independent party (an arbiter's ruling) from our list of
     trusted arbiters (`arbiters` in `insurer.json`, `--arbiter`, or a live list in `startServer(…, { arbiters })`);
     the indemnity amount (`amount_from`) is also set only by that arbiter;
   - the premium has no cancel and is paid out whenever the indemnity is paid out;
   - the plan has an arbiter's fee from the parties' deposits (not from ours);
   - the payment is shielded escrow (`chain-escrow`): there our deposit is tied to the indemnity line;
   - the insurer's deal key and payout address are from our quote.
3. **Coverage deposit** — on deal events (without polling), as soon as the insured has deposited a premium
   of at least the quoted one and one of the parties (not the insurer) has made a deposit for the arbiter's fee: the insurer
   deposits the coverage into the indemnity line from its shielded wallet. If the premium is less than the quoted one, there will be no coverage.
4. **Without an insured event** the deposit is returned and the premium stays with the insurer. The insurer claims
   both lines itself.

## Running
```bash
bun run cli init --public-url http://127.0.0.1:7900 --name "Insurer" --percent 1 --min 1000 --max 100000 --max-coverage 1000000 --currency RUB --arbiter <arbiter did>
(cd ../accord-node && bun run cli chain --data ../accord-insurer/data --url http://127.0.0.1:7600 --id accord-local)
bun run cli serve --port 7900
bun run cli deals
```
An example in commerce is insurance of a shop's cargo: `accord-node/examples/shop` (`--insurer <did>=<url>`).
An example in healthcare is voluntary health insurance: [examples/health](examples/health/health-insurer.ts); the policy is a holder document, and the insurer
places its share of the visit as a deposit in the deal. The scenarios are in `accord-e2e`.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from the contributors.
