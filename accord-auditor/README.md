# accord-auditor — auditor

A framework for a body of a jurisdiction that can open private transactions of the network, but only together with other
auditors and only under a warrant (spec 11, ADR 0023). An example is a court, a tax authority and a central bank with a
two-of-three threshold.

- **An auditor holds a share, not a key.** Every private transaction on the network carries an audit copy: the contents under
  their own key, with the key split between the auditors by Shamir's scheme. One share opens nothing, and nobody has a master key.
- **Only under a warrant.** The warrant is signed by a court the auditor trusts (`courts`). It states what to open (a deal or
  transactions), why, whom to give the shares to and until when. The shares are sealed for whoever the warrant names.
- **Every disclosure is in the auditor's journal** (`audit.disclosed`): under whose warrant, to whom, which transactions. Everyone
  can see how many times copies were opened.
- **Keys can be rotated.** `keys rotate`, then restart `serve`: it tells the network, and wallets take new keys from the auditor.
  Earlier transactions still open and are found under a warrant.
- **A false copy shows.** After opening a copy, the recipient recomputes the transaction's commitments from its numbers and
  checks them against the network.
- **A treasury** (`Treasury`, ADR 0136): the wallet of a tax authority. The withheld tax arrives by itself; when a purchase has been returned, the seller's request is checked against the network and the tax is paid back, once.

```bash
bun install
bun run cli init --data data/tax --name "Tax authority" --court <court did>
bun run cli serve --data data/tax --chain-url http://127.0.0.1:7600 --port 7901
```

The auditor itself is built on the node framework (`accord-node`): journal, passport, server. To collect shares and open copies,
use `disclose()` from `src/disclose.ts`. The end-to-end scenario is `accord-e2e/test/audit.test.ts`.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government systems; the license includes a
patent grant from contributors.
