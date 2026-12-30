# accord-gateway — the Accord gateway for any AI agent

Accord does not have a "brain" of its own yet. The gateway lets **any** AI agent (Claude, ChatGPT, Cursor…)
act in Accord on behalf of a person. The agent is given **one link**: it connects, receives
instructions and tools, and starts working.

```
AI agent ──MCP / A2A / text──► accord-gateway ──Accord protocol──► indexers · shops · carriers · Accord network
                    the person's keys, passport, shielded wallet, area and address; confirmations
```

## Access
- **An AI connects only with a key** issued by the person:
  `bun run cli client add <name>`. The key is shown once; the gateway stores only its hash.
  - MCP — the header `Authorization: Bearer <key>`, for example:
    `claude mcp add --transport http accord http://127.0.0.1:7700/mcp --header "Authorization: Bearer <key>"`.
  - A2A — the same header; the agent card declares the Bearer scheme.
- **Without a key, or with a revoked one — 401.** List of connections: `client list`. Revocation: `client revoke <id>` —
  takes effect from the next request. Only the cards and `/accord.md` are open.
- **The person confirms everything that moves money or speaks in their name.** That is:
  - payment;
  - facts about a deal (`accord_report`, for example "received" — it releases the payout immediately);
  - a dispute with a deposit;
  - a settlement;
  - a review.

  The AI receives a confirmation number, and the result arrives as an `action.done` event.
  Confirming is possible only on the `/confirm` page through the person's personal link.

## Security
- **The AI never sees the keys.** The gateway signs and pays.
- **Only the person can rotate the keys:** `bun run cli keys rotate --data <directory>` while the gateway is stopped. It needs the
  next-key secret (`next-key.json`, created by `init`; it is best moved off the machine). The did, passport, journal and wallet stay,
  and nobody accepts the old keys after the rotation (ADR 0022).
- **The AI never sees the exact address.** The gateway gives it only to the carrier, sealed.
- **The person is not visible on the network.** Money is in a shielded wallet, and every deal has its own one-time
  key; each party sees only its own part of the agreement.
- **Only the person confirms a payment** — on the gateway's page through a personal link
  or in advance, with open AP2 mandates that carry constraints (below). The AI has no "confirm" tool.
- **The personal link works once and for 15 minutes.** `serve` prints it, `bun run cli link` makes a new one. It opens a session in the
  browser (a cookie that scripts and other sites cannot use, for 7 days), so the secret is never in the address of the page. To end all sessions,
  delete `owner-token` and restart the gateway.
- **The person sees who gets the money:** the did and the name from the passport the gateway has verified. A name given by the AI or by an offer is not shown: the page says that the name is not verified.
- **An unanswered request expires after 24 hours**, the same as a refusal (`confirmation.expired`).
- **AI connections do not see each other's requests** and their results; events about deals, the account and devices are common.

## AP2 — payment by mandates (ADR 0033)
The gateway speaks [Agent Payments Protocol](https://ap2-protocol.org/) v0.2: the external AI agent is the Shopping Agent, the person's
page is the Trusted Surface, the gateway is the Credential Provider and verifies on the merchant's behalf, and the payment method is `accord.money`
(issuers' money on the Accord network, escrow). The code is in [src/ap2/](src/ap2/), without third-party libraries (WebCrypto).

- **With the person.** A sphere tool asks for payment confirmation → `ap2_checkout` gives the Checkout JWT, its hash and a nonce →
  the person confirms → an `ap2.mandates` event (closed mandates in their name) and `ap2.payment_receipt`.
- **Without the person.** `ap2_request_mandates`: the AI sends constraints and its own P-256 key, the person confirms, and the gateway
  signs open Checkout and Payment Mandates (SD-JWT, ES256). For each payment the AI closes both with its key
  (KB-SD-JWT: `sd_hash`, `aud` — the gateway's did, `nonce` from `ap2_checkout`) and calls `ap2_pay`. The gateway checks the chain,
  the binding to the order and the constraints, keeps track of the budget and the number of payments, and pays by itself. A refusal is a receipt with an error.
- **Constraints:** `checkout.allowed_merchants`, `checkout.line_items`, `payment.amount_range` (required),
  `payment.budget`, `payment.allowed_payees`, `payment.allowed_payment_instruments`, `payment.agent_recurrence`
  (the number of times and the `frequency`, by calendar dates: `MONTHLY` — not before the same day of the next month),
  `payment.execution_date`; the gateway sets `payment.reference` itself. An unknown constraint means refusal.
- **A mandate without recurrence is single-use.** A failed payment does not use it up. Active mandates are on the person's page,
  with a "Revoke" button (effective immediately).
- **AP2 signatures are classical (ES256).** This is why a root mandate is accepted only if this very gateway issued it and it has not been
  revoked (`ap2.json`); the person's hybrid post-quantum signatures still go to the network.
- **The person's device (ADR 0069).** The person connects their device with a one-time code (the `link` value of a personal link): `POST /surface/enroll`
  with `Authorization: Bearer <code>`, `{ device: did }`. The verifier that issued the passport issues an `accord.user.1` credential for the device's key. From then on the
  device signs the mandates (`TrustedSurface`, [src/ap2/surface.ts](src/ap2/surface.ts)) with a hybrid signature, and the gateway
  only verifies them. Requests arrive over the `ap2.surface.watch` stream, the answer is `ap2.surface.answer`. Only the device
  confirms a payment; the gateway's page does not. Revoking the passport or disconnecting the device takes effect immediately.

## Device agents (ADR 0110)
A refrigerator, a car or a bot is a participant itself (`Device` in `accord-agent`): it searches, agrees and pays without this
gateway, even while the gateway is off. The gateway is the owner's side ([src/devices.ts](src/devices.ts)):

- **Permission** (`accord_device_grant`, the person confirms): a power of attorney for the spheres of the rules, an
  allowance on the network and the rules — `auto` (with a ceiling per order and per period), `ask`, `refuse`.
- **Questions** wait on the device and appear as confirmations when the gateway connects. A "yes" opens an allowance for
  exactly that order; what is not needed comes back.
- **Something is wrong** (`accord_device_problem`, the person confirms): the device stops the payout and disputes; the arbiter's
  fee is put up from the person's money and comes back if they are right.
- **News**: events `device.order` and `device.notice`; `accord_devices` lists rules and latest orders.
- **Taking the permission back** — a button on the person's page or `accord_device_revoke`: a network operation, it works
  even if the device is offline. The person needs a passport to grant a permission.

## Joint purses (ADR 0127)
Common money of a family, flatmates or a workplace ([src/purses.ts](src/purses.ts)): `accord_purses`, `accord_purse_propose`, `accord_purse_put`, `accord_purse_pay`,
`accord_purse_change` (new rules, an invitation), `accord_purse_budget_stop` (a budget is proposed with `budget` in `accord_purse_propose`, ADR 0129), `accord_purse_motion` (a proposal to an assembly, ADR 0130), `accord_purse_leave`; `purse` (and `for_principal` — in an enterprise's name, ADR 0128) in `commerce_prepare_purchase` and in `accord_device_grant`. The AI proposes, the person confirms; a question of another member appears as
a confirmation too, with the recipients from the signed agreement. Event `purse.notice` — news of the members.

## Will (ADR 0133)
`accord_will`, `accord_will_make`, `accord_will_withdraw` ([src/will.ts](src/will.ts)): the person confirms each on their page. If the registry has recorded a death by mistake, the page asks the person whether they are alive, and goes on asking until the time to
object is over; the AI cannot answer that. Events: `will.state`, `will.inherited`.

## MCP endpoint (`/mcp`, Streamable HTTP, specification 2026-07-28)
SDK v2 (`@modelcontextprotocol/server`). No sessions: every request is served separately.
Older clients (2025) also work.

- **Instructions** on connection: what Accord is and how to work with it. Plus the resources
  `accord://guide` and `accord://schemas`.
- **General tools:**
  - `accord_whoami` — who I am, the passport, indexers and nodes, whether the area and address are set;
  - `accord_add_indexer` — connect an indexer by link;
  - `accord_add_node` — add an organisation's node to the person's own node list, without an indexer:
    the passport is checked against the accreditors from `--accreditor`;
  - `accord_schemas` — the indexers' data schemas;
  - `accord_search` — search with verification of the answers; finds are numbered h1, h2…;
  - `accord_deals` — deals;
  - `accord_report` — report a fulfilment fact;
  - `accord_review`, `accord_reputation` — a review of a party to a deal and a participant's reputation (in
    search results every record author has `author_reputation`);
  - `accord_next_event` — wait for the next event;
  - powers of attorney (ADR 0096–0098): `accord_powers` — what the person holds and has granted, allowances; `accord_power_grant` (a bundle:
    the power of attorney, a payout address, keys for purchases — to pass to the representative), `accord_power_accept`,
    `accord_power_revoke`; allowances — `accord_allowance_key`, `accord_allowance_open`, `accord_allowance_accept`,
    `accord_allowance_close`. The person confirms granting, revoking, and opening and closing an allowance. Deals for a principal use
    the `for_principal` parameter of the sphere tools (`media_buy` and `commerce_prepare_purchase` also have `from_allowance`; with `board_post` the money goes to the principal);
  - money (ADR 0102): `accord_money` — the wallet and the bank account; `accord_bank_set` — the issuing bank where the person has an account (from
    then on whatever is missing for a payment is minted from the account automatically), `accord_bank_fund` — top up the wallet from the account, `accord_cash_out` —
    cash out to the account. The person confirms setting the bank, topping up and cashing out;
  - `accord_claim` — a claim after a deal is closed (ADR 0138, 0139): to an arbiter of that deal, the person confirms the sum, the words and the fee; `from_allowance` — the fee from the allowance of the principal who paid (ADR 0147), `from_purse` — from the joint purse that paid (ADR 0151);
  - `accord_purchases_for_me` — what representatives and devices have bought with the person's money, and what nobody has told about (ADR 0148); the event is
    `purchase.for_you`. The person can return it or complain by themselves. What a common device has bought from a joint purse is seen by all
    its members (ADR 0150), also in `accord_purses`. While the order is open, the person can cancel it, confirm it or open a
    dispute themselves (ADR 0152): `accord_report`, `commerce_dispute`; so can a member of the purse who could have paid this sum alone (ADR 0154);
  - `accord_appeal` — appeal an arbiter's ruling while the money waits (ADR 0164), or give the person's side after the other one has appealed; the person confirms it and the fee;
  - `accord_show_arbiter` — in a dispute, show the arbiter sealed parts of the deal by their names (ADR 0155); the person confirms which;
  - `accord_claims_received`, `accord_claim_answer` — claims against the person (ADR 0141): events `claim.received` and `claim.reminder`, open ones are also on the
    person's page; the person confirms the answer and the deposit;
  - secret ballot (ADR 0100): `accord_ballot_open`, `accord_ballot`, `accord_vote` — the person confirms opening and voting; a vote given to somebody else or for somebody (ADR 0166): `accord_vote_key`, `accord_vote_give`, `accord_vote_for`; `units` — votes by securities;
  - `accord_spheres`, `accord_open_sphere`, `accord_call` — spheres (below).
- **Spheres on demand.** The gateway core knows nothing about spheres: each sphere is a `Sphere` from `examples/` (a name, one
  line on "what it can do", indexer schemas, tools). At first the AI gets only the core (30 tools with AP2, powers of attorney and voting instead of 53 —
  a third of the text in context). A sphere opens by itself on a search with its schema (`accord_search` for `media` opens
  subscriptions) or with `accord_open_sphere`; the client is sent `tools/list_changed`. Each AI connection has its own open spheres
  (`spheres-open.json`), and they survive a restart. For a client that does not re-read the list, `accord_open_sphere` returns
  the descriptions, and calls go through `accord_call`. The A2A card and `/accord.md` are read once, so they contain all spheres at once.
  The common rules (the person confirms, meetings are confirmed on their page, the deposit to the arbiter) are stated once in the instructions, not in every
  description.
- **Sphere tools** are in [examples/](examples/). An example is `commerce_prepare_purchase`:
  quotes from the shop and the carrier, then a confirmation request to the person. After the confirmation
  the gateway itself concludes the agreement (buyer, shop, carrier) and locks
  the payment. In a dispute the network draws the arbiter from those shared with the shop and the carrier whose fee fits within
  the caps of all parties (`--accreditor` — whose arbiter accreditations the person trusts). `commerce_dispute` opens a dispute: a fact to the network, a deposit (the arbiter's fee)
  and a statement to the arbiter; the ruling arrives as an event. `commerce_settle` is a settlement.
  `commerce_return` — a return of a purchase or a part of it (ADR 0139): the shop names the sum and the place, the person confirms; at the counter
  `bringBack(gw, link)` calls the shop's terminal over the near channel, with consent on the person's page (`returnsSection` shows what is to be brought).
- **Taxi** — [examples/taxi](examples/taxi/ride.ts), enabled with `serve --taxi-indexer <did>=<url>`:
  `taxi_order` (from where to where, a fixed fare or haggling; the cars' answers arrive as `taxi.bid` events), `taxi_book` (the gateway itself
  checks the car's passport, the driver's shift and the reputation by its anchor; the person confirms the payment), `taxi_report`
  (`ok`, `not_here`, `cancel`, `disputed` — also with confirmation). **The meeting goes over the near channel** (Bluetooth LE, NFC;
  ADR 0026): the challenge comes from the party to the deal that is nearby (a driver at boarding, a courier, a counter, a reception desk) —
  `gw.answerMeeting(link)`; the person consents on their own page, and the AI sees only that a meeting was requested. There are no codes to
  show: the confirmation is signed for that challenge and is valid only for that party.
- **Rental** — [examples/rental](examples/rental/rent.ts), enabled with `serve --rental` (the catalog is a rental indexer in
  `--indexer`): `rental_prepare` (a find from `accord_search` with the `rental` schema, dates; the gateway checks the vehicle's passport and
  chooses the arbiter; the person confirms the payment and the deposit), `rental_act` (the handover or return act at the owner's;
  the gateway recalculates the amounts itself and will not sign an incorrect act; the person signs on their side; at the meeting the device confirms only a signed act), `rental_report`
  (`cancel`, `disputed`).
- **Clinic** — [examples/clinic](examples/clinic/visit.ts), enabled with `serve --clinic`: booking a doctor, cancelling, the visit.
  The AI does not read the health card; it sees only the list of documents.
- **Tickets** — [examples/cinema](examples/cinema/tickets.ts), enabled with `serve --tickets`: buying for a group, a gift
  to a friend, returning to the box office. At the entrance the turnstile calls the person's phone.
- **Classifieds board** — [examples/board](examples/board/board.ts), enabled with `serve --board`: `board_post`,
  `board_search` (one object — one card), `board_offer` (your own price: the seller's AI answers by itself — agreed, a counter-offer
  or a final one; `board_buy` buys at the last answer), `board_haggle` (the seller's haggling threshold, which buyers do not
  see; every offer produces a `board.offer` event), `board_buy`, `board_withdraw`, `board_mine`,
  `board_complain` (a complaint to the board: a dispute with an arbiter; if the author is wrong, their deposit goes to the board), `board_dispute` (the
  buyer's dispute in a safe deal goes to the deal's arbiter), `board_evidence` (explanations to the arbiter; the seller gets the event
  `board.disputed`). It is not the AI that confirms the handover of the item: the seller's phone requests a meeting over the near channel
  (`handOver(agent, id, link)`), and the buyer's phone answers.
- **Work** — [examples/hire](examples/hire/jobs.ts), enabled with `serve --jobs` (a job board in `--indexer`): `jobs_search`, `jobs_watch` (new vacancies as `jobs.vacancy` events),
  `jobs_card` (an anonymous card employers can find), `jobs_mine`, `jobs_withdraw`, `jobs_block`, `jobs_apply` (a find or an invitation from a `jobs.invited` event), `jobs_offer`. The person confirms
  the card, the application, revealing who they are and the contract.
- **News** — [examples/news](examples/news/news.ts), enabled with `serve --news`: `news_sources` (a direct subscription to a
  newsroom's journal), `news_topics` (a subscription to a topic — a query to an indexer; new items arrive as `news.new` events),
  `news_feed` (events built from facts, with the number of independent sources), `news_read` (edit history, comments, reactions,
  checks, translations; paid stories are bought automatically within the budget), `news_respond` (a comment, a reaction, a check —
  public, with the person's confirmation), `news_report` (a fact as an eyewitness, with a capture proof from the person's camera), `news_budget`, `news_buy` (beyond the budget),
  `news_checkers` (trusted checkers), `news_bond` (an optional witness bond: a higher limit), `news_complain`
  (a complaint to an indexer about a record). The feed shows how many of an event's facts are backed by a verified photo;
  reading a story shows the capture proofs and the source's own answers.
- **Events** (confirmation, deal concluded, payment locked, "handed over",
  "delivered", payouts, balance) reach the gateway through Accord subscriptions, and it **immediately** sends them
  to subscribers of the MCP resource `accord://events` (`subscriptions/listen` from the specification
  2026-07-28). The client receives a notification and reads the resource. For clients without subscriptions there is
  `accord_next_event`: it answers at the moment of the event.
- There are no periodic pings in the streams (`keepAliveMs: 0`).

## Running
```bash
bun install
bun run cli init --data data/me
bun run cli owner --data data/me --file owner.json     # { "zone": {...}, "address": {...} }
bun run cli serve --data data/me --port 7700 --chain <network did>=http://127.0.0.1:7600 --chain-id accord-local --accreditor <did>=<url> --indexer http://127.0.0.1:7300
# connect Claude Code:
claude mcp add --transport http accord http://127.0.0.1:7700/mcp
```

The easiest way to try it is through `accord-e2e`: `bun run demo` brings up the whole world together with the gateway.

## A2A endpoint (`/.well-known/agent-card.json`, specification v1.0)
SDK `@a2a-js/sdk` 1.3.0, JSON-RPC transport on `/a2a`, SSE event stream.
- **The agent card** lists the skills, which are the same gateway tools, plus `accord_watch`.
- **Calling a skill** is a message with a `data` part: `{ "tool": "<name>", "arguments": { … } }`.
  The gateway does not understand free text: it has no AI of its own. It answers text with an explanation of how to
  call the skills.
- **A purchase is a task.** First `working` and "waiting for the person's confirmation"; after
  the confirmation, an artifact with the deal id and `completed`; on refusal, `rejected`. All
  statuses arrive in the stream immediately.
- **`accord_watch`** is a task that streams deal events: payment, "handed over", "delivered",
  payouts. It does not finish by itself; it is cancelled.
- **AP2 over A2A** (spec 14 §A2A, ADR 0074). If AP2 is enabled, the card declares the extension
  `https://github.com/google-agentic-commerce/ap2/v1`. A payment by mandates is a message with the
  `data` parts `ap2.mandates.CheckoutMandateSdJwt` and `ap2.mandates.PaymentMandateSdJwt`. The extension is
  requested with the `A2A-Extensions` header. The answer arrives as artifacts: `ap2.CheckoutReceipt` immediately,
  `ap2.PaymentReceipt` when the payment is executed.

## `/accord.md` (and the root `/`)
Plain-text instructions for any agent that can only read the web: what
Accord is, how to work with it, all endpoints and all tools with JSON schemas of their arguments.

## One link
It is enough to give the agent the gateway's address, for example `http://127.0.0.1:7700`:
- an agent with MCP connects to `/mcp`;
- an agent with A2A finds the card at the standard address;
- any other agent reads the root, that is, `/accord.md`.

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government systems; the license includes a
patent grant from contributors.
