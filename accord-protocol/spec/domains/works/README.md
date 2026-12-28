# Profile `works` — contract work (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0036-domain-works.md`. Implementation: `accord-node/examples/works/` (contractor),
`accord-agent/examples/works/` (client), `accord-indexer/examples/works-indexer/` (catalog),
`accord-verifier/examples/works-registry/` (registry with permits).

A tradesperson at home and remote work are one sphere: the only difference is what proves the result (photos or files).

## Roles
| Role | Who | Acts through |
|---|---|---|
| `client` | Client: a person or an organization | Agent |
| `contractor` | Contractor: a tradesperson, a crew, a studio | The contractor's node |
| `arbiter` | Arbiter — mandatory, common to the parties, drawn by the network after a dispute (spec 06); not a role of the agreement | The arbiter's node |

## Passports (section 09)
- **Contractor** — a passport of a person (`human`, `anchor` of the sphere `works`) or of an organization (`legal_name`).
- **Permit** — a claim in the contractor's passport: `permit_electric` (electrical work), `permit_gas` (gas). Without it
  the contractor MUST NOT take work of that kind, and the client's agent MUST check the permit by the passport in the
  quote.

## Catalog (indexer schema `works`)
- `works.contractor` — a card: name, kind (`company` | `private`), description.
- `works.service` (key — `code`): kind of work `trade`, name, price "from" (`price_from`), place and travel radius
  (`location`, `radius_m`), remote (`remote`).
- Kinds of work in v0: `plumbing`, `electric`, `gas`, `tiling`, `painting`, `design`, `code`, `text`, `translation`.

## Scenario
1. **Search**: a tradesperson nearby — `near`; a remote one — `remote: true`.
2. **Estimate** — the quote `{ trade, job }`:
   - stages `stages: [{ title, due_ms, accept_ms, on_site? }]`, up to 4: the delivery deadline from the payment lock (it
     grows from stage to stage) and the review period; `on_site: true` — on-site handover (below);
   - the stage prices and the total are sealed for the client and the contractor (`prices`);
   - the contractor's passport with selective disclosure (`credential`), including permits;
   - arbiters and the fee ceiling, `deal_key`, `pay_to`.
3. **Agreement**: the arbiters' lot is in the terms; the payment for all stages is locked at once, one line per stage. The
   contractor checks that the line of each stage is for the price in the estimate and posts the guarantee of the
   arbiter's fee.
4. **Stage delivery** — the fact `done_k` (`k` starts from one), `data.about` is the hash of the **stage act**:
   `{ stage, title, summary, photos: [hash], files: [{ name, id }], at }`, `id` is the file digest (as in storage,
   section 13). The client collects the act and the files from the contractor with the message `works.act`
   `{ agreement }`.
5. **Acceptance** — the fact `accepted_k` with the same `about`. The client's agent MUST accept a stage only if the
   contractor's act is the one submitted to the network and every file matches the act. Silence during the review period
   means accepted.
5a. **On-site handover** (`on_site`, ADR 0076) — work at the client's home. The client collects the stage act with the
   same `works.act`; the agent MUST check the files and confirm the meeting over the near channel (05 §Meeting) only
   over the hash of this act. The contractor writes `done_k` with `about` — the hash of the act — and the meeting proof
   `cosign`. The meeting is both delivery and acceptance: `accepted_k` is not needed, and an on-site stage is not
   accepted by silence. `done_k` without a meeting does not deliver the stage.
6. **Stop** — the fact `stop` `{ reason }` by either party: undelivered stages are cancelled.
7. **Dispute** — the fact `disputed` by either party; the client makes a deposit — the arbiter's fee. The ruling `ruling`:
   `stage_1`…`stage_4` (hidden amounts), `forfeit`, `reason`.

## Payment (plan `works/v0`)
By the general rule of stages (section 05 §Stages):
- a payout to the contractor for each stage: the amount comes from the arbiter's ruling, otherwise it is the stage price;
- it is released by acceptance, by silence after delivery (without a dispute) or by the arbiter's ruling; an on-site
  stage only by `{ cosigned: { fact: done_k, by: contractor, with: client, near: true } }` or by the arbiter's ruling,
  and it is also delivered only in this way;
- it is cancelled if the stage is not delivered, there is no dispute, and the work was stopped or this or an earlier
  undelivered stage is overdue;
- `refund_all` is the same for the first stage: nothing delivered — everything goes back;
- **arbiter's fee** — from the deposits: the contractor posts the guarantee at once, the client when opening a dispute;
  the loser pays; without a dispute it is cancelled when every stage is paid or cancelled.

## Warranty after delivery (ADR 0042)
- The contractor MAY give a warranty: `warranty { ms, fix_ms }` in the quote, the retention `prices.retention` is part
  of the price of the last stage (the total for the client is the same). The retention is a separate line, so there are
  no more than three stages with a warranty.
- The retention goes to the contractor when the last stage is accepted and `ms` has passed since its delivery without a
  claim or a dispute.
- **Claim** — the client's fact `defect { what }` within the warranty period. The contractor repairs it — the fact
  `fixed`; the client accepts (`fix_accepted`) or stays silent for `accept_ms` — the retention goes to the contractor.
  If it is not repaired within `fix_ms`, the retention goes to the client. A dispute goes to the arbiter, ruling field
  `retention`.

## Change order (ADR 0042)
A change to the work along the way is a separate deal `works/v0` with `change_of: <id of the main one>`: its own stages,
its own payment. The contractor gives a quote `{ trade, job, change_of }` only to the client of an unclosed main job;
the lot is within the one of the main deal. A reduction of the work is a stop (`stop`) of undelivered
stages. The deals live separately: stopping the main one does not affect the change order.

## Preliminary agreement and earnest money (ADR 0079)
The client MAY book the contractor in advance: `preliminary: true` in the estimate request. A contractor that agrees
answers with `earnest: { amount, due_ms, counter_ms }` (the earnest money is less than the price of the first stage);
one that does not agree refuses. The plan is the general rule (spec 05 §Earnest money) on top of the stage plan:
`to = contractor`, `rest` — the total without the earnest money, `counter` — the earnest money, `success` — the first
stage is accepted, `fault` — the contractor stopped the work without delivering the first stage. Payout numbers: after
the payout to the arbiter come the earnest money and the counter-earnest; the number of the payout to the arbiter is the
number of stages (+1 with a retention).
- On opening, the client locks only the earnest money; the contractor posts the counter-earnest and the guarantee of the
  arbiter's fee.
- By `due_ms` the client pays the balance as a deposit: the first stage less the earnest money, the other stages and the
  retention. The contractor starts work only after that; the stage deadlines are counted from the balance deadline.
- If the client withdraws (`withdraw`) or does not pay the balance, the earnest money goes to the contractor. `stop`
  before the balance is paid does not return the earnest money (`refund_all` takes effect only after payment). If the
  contractor withdraws, the client gets double the earnest money.

## Tender — the client's reverse auction (ADR 0084)
The client MAY choose the contractor by auction (spec 05 §Auction, `reverse`): a lot with `about: { trade, job }`, the
ceiling `max_price` and a bid deposit; the organizer is the client's agent (its message server accepts bids). The
contractor bids a price for the whole job. The result: the winning contractor gives an estimate only to the organizer of
this lot and only for the same job (`{ trade, job, lot }`): `tender` — the lot, the total of the prices — its bid (the
stage prices of its estimate are scaled to the bid proportionally). The client's agent MUST check the estimate total
against the bid. When the contract is concluded and paid, the client submits `settled` and the bid deposit goes back to
the winner; if the winner has not taken the job by the purchase deadline, the bid deposit goes to the client.

## Long works — more than 4 stages (line move, ADR 0094)
An estimate MAY be longer than 4 stages (up to 7, with a warranty up to 6) — not under a tender and not as a change
order. Then in the quote `stages` holds the first 3 stages, `next` the rest (deadlines count from the payment of the
continuation), and the prices are in `prices.next`.
- **Warranty** — on the last stage, that is, in the continuation: the retention travels there in the continuation line
  (its amount is the `next` stages plus the retention), there is no warranty in the first deal; the estimate of the
  continuation repeats `warranty` and `retention`.
- **Earnest money** (preliminary agreement) — in the first deal, towards its first stage; the balance includes the
  continuation line.
- The client locks the whole amount at once: the lines of the three stages and the **continuation line** — the sum of
  the `next` stages. Its payout to the contractor is only by the arbiter's ruling (field `next`); it is cancelled if the
  work was stopped, the last stage of the first deal was not delivered by the deadline, or the client did not continue
  by `continueBy` (the delivery deadline of the last stage plus two review periods); `move` — after the contractor's
  fact `continue`.
- The continuation is its own deal `works/v0` with `continues: <id of the first>`: the estimate
  `{ trade, job, continues }` has stages and prices exactly from the first deal, the lot is within its lot. Having
  concluded it, the contractor marks in the first deal `continue { moves: [{ escrow, terms }] }`,
  `terms = hashId({ plan, keys })` of the continuation.
- The client's agent MUST check that the stages and prices of the continuation are from the first deal and that
  `continue` named precisely its agreement with its plan and keys; then it moves the continuation line there in full, as
  the lines of the continuation stages. The money does not leave escrow: from the start the contractor sees that the
  whole job is locked.

## Deferred
- The client's materials.
- Long works under a tender; more than 7 stages; a gateway for AIs.
- On-site handover without the client (a country house, an office) — confirmation by a trusted person.
