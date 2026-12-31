# Sphere "nursery and nanny" — profile care/v0

ADR 0172. Implementation: `accord-node/examples/childcare/` (nursery or nanny), `accord-agent/examples/childcare/` (parent, whoever comes for the child), scenarios —
`accord-e2e/test/childcare.test.ts`.

## Roles
`parent` — the payer; `carer` — the claim `childcare_license`; `arbiter` — mandatory, drawn by the network after a dispute (spec 06). `guardian` — whoever brings or takes the child: the parent, or the holder
of the parent's power of attorney (spec 04) for profile `care` in role `guardian`. It is not a role of the agreement.

## Quote and agreement
Quote `{ days: [{ from, to }] }` → `days`, `tariff { day, absent, late_step, late_ms, max_late }`, `notice_ms`, `currency`, `plan { bill_ms, claim_ms }`, `until` (the end of the last day), `credential`,
arbiters, `deal_key`, `pay_to`. In the agreement `child { name, born, notes? }` is sealed for the carer. The parent locks `days × (max(day, absent) + max_late)`.

```
quiet = bill by carer ∧ not disputed ∧ (accepted by parent ∨ claim_ms after bill)
payouts:
  0 → carer    amount_from: ruling.price | bill.price   release: quiet ∨ ruling
  1 → arbiter  from_deposits   release: ruling   cancel: quiet
refund_all: not bill ∧ not disputed ∧ (time until + bill_ms ∨ not in ∧ cancel)
dispute_event: disputed;   forfeit_from: ruling.forfeit
```

## A hand-over
1. `care.come { agreement, kind: in | out, power? }` — from whoever has come, signed by their key. The carer checks that it is the parent or that the power is in force, revocation in the network
   included, and answers with the act `{ kind, day, who, at }`.
2. A near meeting (spec 05 §Meeting over the near channel): `with: guardian`, `peerKey` — the key of `who`, `about` — the hash of `{ care: { deal, kind, day, who, at } }`.
3. The carer MUST check the power once more after the meeting and MUST NOT give the child if it has been revoked.
4. The fact `in` or `out { day, about }`. On this event the parent's agent MUST take the signed act (`care.act { agreement, about }`), check the signature and that this person is allowed, and otherwise raise
   an alarm at that moment.

The network sees neither the child nor who has come: only that somebody was there on the day by number.

## The bill
| The day | Price |
|---|---|
| `in` and `out` | `day` + `late_step` for each `late_ms` begun after the end of the day, up to `max_late` |
| `absent { day }` by the parent at least `notice_ms` before the day | `absent` |
| `awaited { day }` by the carer | `day` |
| `in` without `out`, or nothing | 0 |

`bill { price }` comes after the last day, when the child has been given back; the sum is hidden, opened for the parent. The agent counts it by the same facts: right — `accepted` at once, wrong — a dispute at once.
An `absent` that reached the carer later than its time allows does not count.

## Deferred
Search at an indexer, groups and their free places, a replaced nanny, a deposit of the carer.
