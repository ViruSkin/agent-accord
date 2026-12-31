# accord-python

A second, independent implementation of the [Agent Accord](https://agentaccord.org) protocol, in Python, written from the
specification (`accord-protocol/spec`) and its test vectors, not from the reference code. A small library and a shop
that sells for pickup and collects its money from the Accord Network. A concept: not for real money.

- `accord/` — keys, records and the journal, envelopes, sealed data, passports, agreements, facts and payment plans,
  shielded notes, audit copies, a light client of the network, a server for a participant.
- `examples/shop/` — the shop: its goods are in `shop.json`, its keys and deals in `data/`.
- `tools/prove.mjs` — makes the proof for claiming money; Python prepares all of its inputs.
- `tests/vectors.py` — the test vectors; `tests/check_agent.py` — a client for `accord-check agent`.

## Run

Python 3.14 with `aiohttp` and `cryptography`, Node 26 for the proofs. The other repositories lie next to this one; the
circuits, proof libraries and common parameters are taken from `../accord-chain` (another place: `ACCORD_CHAIN`).

```
python3 tests/vectors.py                 # passed and failed, by file
python3 examples/shop/shop.py            # the shop on port 7480; needs the demo network of accord-e2e (see --help)
cd ../accord-e2e && bun examples/start/buyer.ts celadon teapot --pickup
```

Checks by the reference tool, from `../accord-check`:

```
bun src/cli.ts participant http://127.0.0.1:7480 --accreditor http://127.0.0.1:7100 --quote quote.json
bun src/cli.ts agent --port 7900         # and here: python3 tests/check_agent.py
```

`quote.json`: `{"items":[{"product_code":"teapot-celadon","sku":"teapot-celadon-600","quantity":1}],"fulfillment":"pickup"}`

`data/next-key.json` is the secret for replacing the keys: move it off the machine.

## Not implemented

- Delivery, arbiters, insurance, tax, returns, goods by weight, powers of attorney. An offer with any of them is refused.
- The handover at the counter (`collected` with a meeting proof): the shop is paid when the buyer signs `received`.
- Spending the money: the shop receives notes and counts them, nothing more. No proofs other than `claim`.
- Key rotation is in the library, but the shop has no command for it.
- A step in the network that fails is taken up again at the next event or after a restart.
