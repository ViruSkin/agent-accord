# Profile `lease` — home rental by the month (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0037-domain-lease.md`. Implementation: `accord-node/examples/lease/` (landlord),
`accord-agent/examples/lease/` (tenant), `accord-indexer/examples/lease-indexer/` (catalog),
`accord-verifier/examples/lease-registry/` (registry of people, organizations and property registries).

A flat, a house or a room by the month. New for the core — **recurring payments** (section 05).

## Roles
| Role | Who | Acts through |
|---|---|---|
| `tenant` | Tenant: a person | Agent |
| `landlord` | Landlord: a private individual or an agency | The landlord's node |
| `arbiter` | Arbiter — mandatory in the contract, common to the parties, drawn by the network after a dispute (spec 06); not a role of the agreement | The arbiter's node |

## Passports and the right to let
- **Tenant** — a person's passport (`human`, `anchor` of the sphere `lease`), sealed for the landlord.
- **Landlord** — a passport of a person or an organization.
- **The right to let** — a title document `property.title` (shared by spheres, [property](../property/README.md)): the
  holder is the landlord, fields `property` (= `unit`), `kind`, `description` (address); signed by the **title
  registry** — an organization with the claim `title_registry`. The landlord shows it in the quote. The tenant's agent
  MUST check: the registry's signature, that the holder is the one giving the quote, that the home is the right one.
  Someone else's document will not pass: they are not its holder.

## Catalog (indexer schema `lease`)
- `lease.landlord` — a card: name, kind (`company` | `private`), description.
- `lease.unit` (key — `unit`): kind (`apartment`, `house`, `room`), rooms, floor area, monthly price `rent`, deposit,
  place, furnished or not.

## Contract
1. **Quote** `{ unit, months }` (up to 24): the monthly price and the deposit are sealed for the tenant and the landlord
   (`price`), the start `from`, periods `timing { checkin_ms, period_ms, claim_ms, end_grace_ms }`, the title document
   `title`, arbiters and the ceiling, `deal_key`, `pay_to`. The agent checks that the monthly price is not higher than
   in the listing.
2. **Agreement**: roles `tenant`, `landlord`, with an arbiters' lot. The tenant locks the first month and makes the deposit;
   the landlord checks the amount of the first month and posts the guarantee of the arbiter's fee.
3. **Check-in** — the landlord's fact `checked_in` with the tenant's meeting proof over the near channel (ADR 0026) over
   the **check-in act** `{ kind: 'checkin', unit, photos, meters, keys, at }`; the first month goes to the landlord.
4. **Months** `k = 1…months−1` — by section 05 §Recurring payments: on the day `from + k·period_ms` the tenant's agent
   requests a quote `{ lease, month: k }`, concludes an agreement `{ lease, month }` without an arbiter (roles `tenant`,
   `landlord`) and locks the monthly price; the money goes to the landlord at once. The landlord refuses if the month is
   outside the term, is already paid, or the tenant has moved out, and checks the amount. The person can turn automatic
   payment off — the contract does not end, the debt will be in the move-out act.
5. **Move-out** — the fact `moved_out` with a meeting proof over the **move-out act**: photos, meters, keys,
   `months_due` (the started months of the term), `months_paid`, `debt`, `damage` and a description. From the deposit
   the landlord gets the hidden amount `deduction = debt + damage`. The tenant's agent MUST recompute the debt itself
   from its own payments, the damage is accepted by the person; otherwise the act is not signed.
6. **Dispute** — the fact `disputed` by either party; the tenant makes a deposit — the arbiter's fee. The ruling
   `ruling`: `rent` (the first month, if not yet paid out), `deposit` (how much of the deposit goes to the landlord),
   `forfeit`, `reason`.

## Payment (plan `lease/v0`)
- **First month** — to the landlord at check-in or by the arbiter's ruling.
- **From the deposit** (`from_deposit: tenant`) — to the landlord, the amount `deduction` from the move-out act, once
  the claim period has passed without a dispute; the whole deposit if the home is abandoned (the term has ended, there
  is no move-out act and no dispute); otherwise by the arbiter's ruling.
- **Arbiter's fee** — from the deposits; cancelled without a dispute.
- **Everything back** — if there was no check-in by `checkin_ms` or the tenant withdrew before check-in (`cancel`), and
  there is no dispute.
- **Monthly plan**: one payout to the landlord, released at once (`deadline: 0`).

## Early move-out (ADR 0042)
- The landlord's rules are in the quote, openly: `early_exit { notice_ms, penalty_months }`. Without the field only the
  started months are paid.
- **Move-out notice** — the tenant's fact `notice` in the contract; the time comes from the signed fact, the landlord
  learns of it at once.
- In the move-out act, `months_due`: the started months; on a move-out before the end of the term, not less than the
  months until the end of the notice period; without a notice, the started months plus `penalty_months`; not more than
  the term of the contract. The tenant's agent computes it in the same way and otherwise does not sign the act.

## Renewal (ADR 0042)
- A new contract: the quote `{ renew_of, months }` goes only to the tenant of a current contract; the start `from` is
  the end of the previous term; the price is the current one (this is the only way to change the price); `checkin_ms` is
  up to the start plus the usual margin.
- The tenant locks the first month and a new deposit. On the day of the change there is one meeting: the move-out act
  for the previous contract (the deposit returns after the claim period) and the check-in act for the new one. The
  contract plan does not change.

## Auction for the right to lease (ADR 0084)
The landlord MAY let by auction (spec 05 §Auction): the lot is `lease:<unit>:<time>`, a bid is the monthly price for the
term `months` from the lot, not below `min_rent`; the bid deposit is not more than `min_rent`. The card `lease.unit`
contains `auction { lot, months, closes_at, min_rent, deposit }`. Before the result no contract is given for this home;
after it, only to the winner (`{ unit, months, lot }`): `auction` — the lot, in the sealed price `rent` — the bid,
`credit` — the bid deposit. On conclusion `rent − credit` is locked; the landlord submits `bought`. When the tenant has
checked in (the first month goes to the landlord) — `credited`; when the contract has fallen through — `settled`. The
following months are at the full bid.

## Deferred
- Utility payments by meter, several tenants in a contract, a guarantor.
- Eviction for non-payment is a matter of law; the network provides only the debt from the deposit and the arbiter. A
  gateway for AIs in this sphere.
