# Sphere "fundraising" — profile fund/v0

ADR 0089 (post-campaign award — line move, ADR 0094). Implementation: `accord-node/examples/fund/` (organizer),
`accord-agent/examples/fund/` (participant), registry — `accord-verifier/examples/fund-registry`, catalog —
`accord-indexer/examples/fund-indexer`, scenarios — `accord-e2e/test/fund.test.ts`, network —
`accord-chain/test/group.test.ts`.

## Roles
- `backer` — the payer: one pledge is one deal.
- `organizer` — an organization with a passport bound in the network: opens groups.
- `executor` — only in the award contract: an organization with a passport to which the organizer has given the work.

There is no arbiter.

## Catalog
Schema `fund`: `fund.organizer` — a card; `fund.campaign` (key `code`) — name, target `target`, minimum pledge
`min_pledge`, withdrawal deadline `withdraw_until`, decision time `decide_at`; for a campaign with an award, the
deadline for choosing the executor `award_until` and the deadline of the work `finish_by`. The catalog does NOT show the
amount raised: the network counts it.

## Campaign and group
For each campaign the organizer opens a network group by amount (section 12 §Groups): `target`, `currency`, `decide_at`.

## Quote
The request is `{ campaign: code }`. The response contains: `campaign` (code, name, target, `min_pledge`,
`withdraw_until`, `decide_at`), `group`, `deal_key`, `pay_to`. The agent MUST check the campaign against the catalog.

## Pledge
The terms contain `pledge: { amount, salt }`. The plan:
```
reached = group { id, reached }      failed = group { id, failed }
payout → organizer: reached
refund_all: any[ failed, all[fact cancel by backer, not time{ at: withdraw_until }, not reached, not failed] ]
```
The participant locks a line to the organizer for `amount` with the hidden condition `{ min: amount, salt }`. From the
opening of the line the organizer checks the amount and the currency and admits the deal to the group. When the admitted
pledges reach the target, it sends `group.sum` in batches of up to 32 pledges, the threshold of a batch being its share
of the target in proportion to the batch amount: the network does not learn the amounts. If a pledge in the proof is
withdrawn, the organizer proves again. The organizer MUST accept only this plan, with `amount ≥ min_pledge`.

## Fulfillment
1. Before `withdraw_until` the participant MAY withdraw with the fact `cancel`: the pledge goes back. A later withdrawal
   does not return the pledge: the organizer has a window before the decision to prove the target again without the
   withdrawn pledges.
2. At the moment of the decision: if the sum proof is in force, all payouts go to the organizer; if not, everyone gets
   their money back.

## Post-campaign award
A campaign MAY announce an award: `campaign.award = { until, finish_by }` (`decide_at < until < finish_by`) — the
organizer will choose the executor once the target is reached, and the money will go directly to the executor, bypassing
the organizer. The pledge plan is then:
```
payout → organizer: release all[reached, fact release by backer]      — only if the participant released it
                    cancel  all[reached, time{ at: until }]          — no executor was named: back
                    move    fact award by organizer                  — move into the contract (spec 12 §Line move)
refund_all: as without an award
```
When the target is reached, the organizer marks `award { moves: [{ commit }], sealed }` in every pledge deal. The move
is **hidden** (spec 12 §Hidden move): the pledge payout is
`move: { fact: award, by: organizer, hidden: { within: move_ms } }`. The network sees only
`commit = H(contract, terms, salt)`; `sealed` is, encrypted with the participant's key in the pledge deal, `{ executor:
{ did, key, pay_to, credential }, organizer_key, escrow, terms, salt }`, where `escrow = contractId(group)`, `contractId
= hashId({ award: group })`, `terms = hashId({ plan: contractPlan(finish_by), keys })`, `keys = { organizer:
organizer_key, executor }`. The contract is a **pooled deal** of the campaign: the pledges of all participants are moved
into one, the first move opens it; the network does not see which pledges it was assembled from.
```
payout → executor (pool): accepted by organizer     — all pledges
refund_all: any[ failed by organizer, all[time{ at: finish_by }, not accepted] ]   — each gets their own back
```
Before the move the participant's agent MUST check: the campaign has reached the target; the deadline `until` has not
passed; `sealed` decrypts with its key; the executor's passport is that of an organization from a trusted registry, the
payout address is the executor's; the contract is the common contract of this campaign, the hash of the plan and keys is
the same as its own; the fact's `commit` is of this contract, terms and salt. If everything matches, it moves the pledge
in full; if not, it does not move it and within the move period (`move_ms` after award) takes the pledge back as a
wallet note. The organizer accepts the work with one fact `accepted`; if it has not accepted by `finish_by` or has
marked `failed`, each participant gets their pledge back.
