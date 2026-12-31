# Getting started: your first shop, agent and service

In about fifteen minutes you will run a network on your own computer, open a shop in it, buy from that shop with an agent,
and then write a participant of your own. There is no real money here and nothing leaves your machine.

You need Linux (macOS should work too, but has not been tried), [git](https://git-scm.com) and [Bun](https://bun.sh). TypeScript helps from step 4 on.

## 1. Install

```bash
git clone https://github.com/ViruSkin/agent-accord.git
cd agent-accord
for d in accord-*/; do [ -f "$d/package.json" ] && (cd "$d" && bun install); done
cd accord-e2e
```

All commands below are run from `accord-e2e`.

## 2. Start a network

```bash
bun run demo
```

Wait for `Stop with Ctrl+C` and leave this terminal open. You now have everything a small Accord world needs:

| Participant | What it does |
|---|---|
| Verifier | Checks people and organizations and issues passports. In the demo it believes everyone |
| Accreditor | Says which verifiers can be trusted |
| Indexer | Reads the shops' signed journals and answers searches |
| Settlement network | Holds the payment and releases it by the rules both sides signed |
| Bank | Turns money in an account into money in the network. In the demo a newcomer gets ¤10,000 of play money |
| Shops and a courier | Ready-made participants to deal with |

There is no central server among them: each has its own keys, and any of them can be replaced by another.

## 3. Open a shop and buy from it

In a second terminal:

```bash
bun examples/start/shop.ts
```

```
"My First Shop" is open: http://127.0.0.1:7450  did:accord:…
```

In a third one, your agent goes shopping:

```bash
bun examples/start/buyer.ts mug
```

```
variants found: 1
selected: Handmade blue mug (mug-blue); goods up to 450 from "Main store", …; delivery 250, about 4 h
agreement sha256:…: the payment is locked in the network, waiting for the shop
received: the shop and the courier are paid
```

(Lines like `Generated proof for circuit…` are the zero-knowledge proofs that hide the amounts.)

What happened:

1. The shop got a passport, wrote its catalog to its own signed journal and registered with the indexer.
2. The agent searched the indexer and checked every signature in the answer itself.
3. It asked the shop and the courier for quotes directly, and all three signed one agreement. The courier does not see what
   is in the parcel; the shop does not see the address.
4. The buyer's money was locked in the network, not sent to the shop.
5. The shop handed the parcel over, the buyer confirmed that it arrived, and the network paid the shop and the courier.

**Make it yours.** Goods and prices are in [`examples/start/shop.json`](../../accord-e2e/examples/start/shop.json). Prices are in
minor units (45000 is 450.00). Change the title, stop the shop with Ctrl+C, start it again and search for the new words.

**Let an AI buy.** The demo prints a `claude mcp add …` command. Any AI agent that speaks MCP or A2A can shop through this
gateway: give it the address of indexer 1, which the demo prints too, and it will find your shop as well. Purchases wait for your confirmation at the `confirm` link.

## 4. Write your own participant

A shop is only one kind of participant. This is a service that does a job for a fee, in three short files:

| File | What is in it |
|---|---|
| [`profile.ts`](../../accord-e2e/examples/start/profile.ts) | The rules of the deal, shared by both sides |
| [`worker.ts`](../../accord-e2e/examples/start/worker.ts) | The service |
| [`customer.ts`](../../accord-e2e/examples/start/customer.ts) | The agent that orders from it |

```bash
bun examples/start/worker.ts                       # second terminal
bun examples/start/customer.ts "my first deal"     # third terminal
```

```
found: My First Service, passport valid until 2027-01-27
price: 13 RUB
agreement sha256:…: signed by both, the payment is locked in the network
result: MY FIRST DEAL
accepted: the worker is paid
```

### The rules

The heart of a deal is the payment plan. The network carries it out by itself, so neither side has to trust the other:

```ts
export const plan: PlanPublic = {
  payer: 'customer',
  payouts: [{ to: 'worker', release: { any: [
    { fact: 'accepted', by: 'customer' },
    { after: { fact: 'done', by: 'worker', ms: 60_000 } },
  ] } }],
  refund_all: { all: [{ deadline: { ms: 300_000 } }, { not: { fact: 'done', by: 'worker' } }] },
};
```

The worker is paid when the customer accepts the result, or a minute after "done" if the customer keeps silent. If the work
is not done in five minutes, the money goes back.

### The service

A service answers three questions, and the framework does the rest (signatures, storage, keys, claiming the money):

- **`quote`**: what does it cost? Return the terms, or throw an `AccordError` to refuse.
- **`accept`**: do we sign this agreement? Check everything here: what you do not check, you have agreed to.
- **`escrow`**: something happened in the deal. When the payment is locked and the amount is right, do the work and send the
  fact `done`.

Events arrive by themselves the moment they happen. There is nothing to poll.

**Make it yours.** Put your own work into `work()` and your own price into `price()` at the top of `worker.ts`, for example a
call to your model or your API. Then copy the folder to `examples/<your name>` and change the profile: its name, the roles,
the facts.

### Before you use it for something serious

The example is deliberately small. It leaves out:

- **Disputes.** Here a worker who says "done" without doing the work is paid after a minute. Real profiles add an arbiter whose
  ruling the plan obeys: see [`works`](../../accord-node/examples/works/profile.ts).
- **Proof of a meeting.** In step 3 the buyer's word was enough. A real courier and a buyer sign the hand-over with their
  devices next to each other.
- **Hidden prices.** The worker's quote is open to both signers. The shop seals the parts that only some of the parties may see.
- **Being found.** The customer was given the address. To appear in search, publish records by an indexer's schema, as `shop.ts` does.

## 5. If something goes wrong

| What you see | What to do |
|---|---|
| `The demo network is not running` | Start `bun run demo` in another terminal and wait until it is up |
| `Failed to start server. Is port … in use?` | Another copy is already running: stop it |
| `nothing found` when buying | Check that the shop is open and that the words are in the product's title |
| Everything is odd after restarting the demo | A restart creates a new network and erases `data/`. Start your shop and service again too |

## Where next

- [Vision](vision.md): why it is built this way. [Glossary](glossary.md): the words.
- [Spheres](domains.md): ready examples, from a taxi to a loan. The one closest to your idea is the best start.
- [Specification](../../accord-protocol/README.md): if you are writing an implementation in another language. [accord-check](../../accord-check/README.md) then tells you whether your running shop or agent behaves as it must, and [accord-python](../../accord-python/README.md) is an example: a shop in Python, written from the specification alone.
- [accord-node](../../accord-node/README.md) and [accord-agent](../../accord-agent/README.md): what the two frameworks can do.
