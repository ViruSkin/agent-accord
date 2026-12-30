# accord-observer — the Accord observer ("god mode")

It shows everything that happens in the world: every message between participants, every record in the journals,
every deal event on the Accord network. It is a demonstration and debugging tool, **outside the protocol**.

## How it works
1. **The tap in the core** (`accord-core/src/tap.ts`). Copies are taken at the points that all
   communication passes through:
   - sending and receiving envelopes over HTTP;
   - sending and receiving envelopes over WebSocket (journal subscriptions, indexer and arbiter streams);
   - a participant's account at the world's bank (`chain.bank`): the bank's books outside the network, the balance at the moment of change; the screens show the bank account with the wallet next to it;
   - deal events and balances on the Accord network (`chain.deal`, `chain.balance`): the network uses its own connection, bypassing envelopes, so the simulated world relays to the hub what each participant's wallet sees. Amounts on the network are hidden and the goods in the offer are sealed; "god mode" opens them. The screen itself asks the hub to open the goods, the delivery price and the total of each order and shows them in the order card;
   - every block of the network (`chain.block`, relayed by the simulated world): the operations as a stranger reads them, and next to them who the sides are and what was paid. The screens
     "Blockchain" and "Deal" are built on it: a deal can be looked at as a stranger, as each side, or with everything open;
   - new journal records.

   Every copy has `seen_by` — whose code saw it. The "who sees what" mode is built on it.
   Unless it is switched on, the tap does nothing.
2. **Switching it on:**
   - in code — `onTap` / `tapTo`; for the simulated world: `startSimWorld(spec, { observer })`;
   - in separate processes — the environment variable `ACCORD_TAP_DIR=<directory>`. Each process synchronously
     appends copies to its own file `<directory>/<pid>.jsonl`, so nothing is lost on exit and
     nothing keeps the process alive. The hub (`--watch-dir`) reads new lines when the file system notifies it.
     Who is who is in `registry.json` in the same directory (written by `accord-e2e/src/local.ts`).
3. **The hub** (`src/hub.ts`):
   - accepts copies (`/tap`) and numbers them in order of arrival;
   - the same envelope is seen by both sender and recipient: the second time the hub stores and serves only
     a reference to it (`ref`), which halves the data;
   - writes everything to a file (JSONL) and keeps the latest events in memory (`maxEvents`, 200,000);
   - serves the screens (`/live`) immediately: recent history on connection (`snapshotEvents`, 30,000),
     then every event;
   - replays a recording with the original intervals, optionally sped up.
   - the public view also counts what each of those who run the world has done and keeps their latest messages
     (`src/backstage.ts`): the pages "Who makes it work" are built on it.
4. **The participant registry:**
   - who is who: role, name, did, address;
   - what a participant shows about itself on the screen (`profile`): a shop's storefront and locations, a carrier card, a buyer's address.

   In the simulation the participants' keys also go there: only into the hub's memory; they reach neither the recording nor
   the screens. "God mode" uses them to open sealed content (for example, an address that only the
   courier sees) when the screen asks with `reveal`.

## Running
```
bun run hub -- --record recordings/demo.jsonl        # the hub on 7950
cd ../accord-sim && bun run world -- --observer ws://127.0.0.1:7950/tap
bun run hub -- --replay recordings/demo.jsonl --speed 4   # replay a recording

# a local network of separate processes
bun run hub -- --watch-dir ../accord-e2e/local-data/tap
cd ../accord-e2e && ACCORD_TAP_DIR=local-data/tap bun run local
```
The hub listens on 127.0.0.1 only and prints a link to the screen with a random token (`ACCORD_HUB_TOKEN` sets one's own): without it
the hub shows nothing, since any page open on the same machine can reach the port.

**For anybody:** `--public-port 7960` opens a second port with the built screen (`cd web && bun run build`) and a stream without signatures, proofs and ciphertext.
It only shows: sources cannot write there. It is meant for an invented world, because the hub opens what is sealed. The hub's own port never leaves the machine.

The screen is `web/` (TanStack Start + Tailwind + shadcn): see `web/README.md`.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government systems; the license includes a
patent grant from contributors.
