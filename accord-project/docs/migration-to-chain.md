# Moving participants to the Accord Network and "each party gets its own part"

Working plan of 2026-11-24, **completed**; kept as history. The simulation world (`accord-sim`) has also been rebuilt on
the network; the ledger simulator (`accord-ledger`) is no longer used. Decisions: ADR 0009, 0010.

## Decisions
1. **The party to a deal on the network** is a shared layer in `accord-chain` (`Party`):
   - a shielded wallet;
   - one-time deal keys;
   - its own escrow lines and their openings;
   - facts with hidden amounts;
   - it **claims its own lines itself** as soon as the network has marked them "to be paid out" or "to be refunded".
2. **Line openings** travel inside the lock or deposit transaction itself, encrypted for the recipient without
   naming the recipient. The recipient checks their line before acting: the shop does not hand over the goods and
   the courier does not pick them up until their line matches.
3. **"Deposit made" conditions have been removed from the plan.** Deposits are checked by those who need them: the shop
   does not hand over the goods without the insurer's coverage. As a result the plan contains no amounts at all, and each
   party checks the whole of it.
4. **Quotes:** the node seals the sensitive part for the buyer and itself:
   - for a shop — the contents and the prices;
   - for a carrier — the price;
   - for an arbiter — the deal amount (the fee is open);
   - for an insurer — the coverage and the premium, sealed for the shop as well.

   The one-time deal key (`deal_key`) and the shielded payout address (`pay_to`) are open in the quote.
5. **The agreement** (`commerce/v1`):
   - goods — for the buyer and the shop;
   - the delivery price — for the buyer and the courier;
   - the address — for the courier;
   - `payment = { mode: 'chain-escrow', chain, chain_url, currency, plan (without amounts), keys, pay_to }`.
6. **The arbiter drawn by lot** is eligible if its fee does not exceed the `max` ceilings of all parties. Each party
   can check this without knowing the deal amount. Known leak: with a "percentage of the amount" tariff
   the deal amount can be estimated from the fee.
7. **Amounts in facts** ("collected for", shares in a decision, an amicable settlement) are hashes; the openings are
   encrypted for those who need them.
8. **The closure certificate** for reviews is the signatures of more than 2/3 of the validators under a closure from the
   network state.
9. **The arbiter's stake** with the accreditor is an open network transaction, `stake.lock`. The accreditor learns of it
   through a subscription.

## Steps
- [x] M1. `accord-chain`: `Party` (deals, automatic claiming of lines, openings in transactions, amounts in facts), tests
- [x] M2. The `commerce/v1` profile: a plan without amounts, sealed parts, party checks (`accord-node/examples/commerce.ts`, `accord-agent/examples/commerce/plan.ts`)
- [x] M3. Node and agent: quotes with `deal_key`/`pay_to`, the agreement, locking, deposits, facts through `Party`
- [x] M4. The arbiter and the insurer on the network
- [x] M5. The closure certificate signed by validators; reviews and reputation (a party is linked to its role key by its quote or offer; the author by a signature with the key of its role)
- [x] M6. The accreditor: the arbiter's stake on the network
- [x] M7. `accord-e2e`: the world on the network; scenarios for commerce, parcels, the gateway (MCP), A2A; the demo (`demo`). The local network as separate processes (`local.ts`) runs on the Accord Network: a network node, an issuer and issuance through `accord-chain` commands; a purchase across processes has been checked (insurance, arbiter, closure, review)
- [x] M8. Documentation: the commerce profile, spec 07, participants' READMEs (node and examples, agent and examples, arbiter, insurer, accreditor, gateway, indexer, network, end-to-end)
- [x] M9. Bring back the end-to-end scenarios dropped during the move: refusals, accreditation of arbiters (minimum stake, revocation with seizure on the network), catalog updates, passport revocation. The scenario "the shop has nothing to post the guarantee with → everything is returned to the buyer" has been dropped: under decision 3 the plan has no "deposit made" conditions, and the guarantee is checked by whoever needs it
