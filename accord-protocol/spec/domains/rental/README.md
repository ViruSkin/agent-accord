# Profile `rental` — motorbike and car rental (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0013-domain-rental.md`.

## Roles
| Role | Who | Acts through |
|---|---|---|
| `renter` | A person | Agent |
| `owner` | A rental company (organization) or a private owner (person) | The owner's node |
| `arbiter` | Arbiter — mandatory, common to the parties, drawn by the network after a dispute (spec 06); not a role of the agreement | The arbiter's node |

## Passports (section 09)
- **Rental vehicle** — a `vehicle` passport for its key. Claims:
  - `plate`, `category` (`A` | `B`), `model`;
  - `inspection_until` — roadworthiness inspection;
  - `anchor` — an anchor by VIN;
  - `keeper` — the owner's did.
- **Renter** — a person's passport with `human`, `anchor` (sphere `rental`) and the driving license categories
  `license_a`, `license_b`. In the offer it is sealed for the owner (`renter_credential`).
- **Owner** — a passport of an organization or a person.

## Catalog (indexer schema `rental`)
- `rental.owner` — a card: name, kind (`company` | `private`).
- `rental.vehicle` (key — `plate`):
  - `category`, `kind` (`scooter` | `motorbike` | `car`), `model`;
  - `price_per_day`, `deposit`;
  - `location`, `transmission`, `seats`.

## Scenario
1. **Search** at a rental indexer or in one's own node list.
2. **Quote** `{ plate, from, days }`:
   - the price per day, the deposit, the total for the days — all sealed for the renter and the owner;
   - the passport of the rental vehicle;
   - plan periods: `handover_ms` — hand over no later than, `return_ms` — return no later than (from the lock);
   - `day_ms` — the length of a day for the surcharge;
   - arbiters and the fee ceiling;
   - `deal_key`, `pay_to`.
3. **Agreement.** The renter's passport is sealed for the owner; the arbiters' lot is in the terms. The fee for
   the days is locked. The renter makes the deposit at once.
4. **Handover** — the fact `handed` from the owner:
   - `about` — the hash of the handover act (photos, mileage, fuel);
   - `cosign` — the renter's meeting proof with the same `about`, obtained over the near channel (`near: true`,
     05 §Meeting over the near channel).
5. **Return** — the fact `returned`, also with `about` and `cosign`. The act contains the fee for the actual days (`rent`)
   and the surcharge for lateness (`overtime`). The amounts in the fact are hidden; both parties receive the openings.
6. **Damage claim** — `damage` from the owner within `claim_ms` after the return; a dispute (`disputed`) —
   from either party. The arbiter decides (`ruling`).

## Rental extension
- The owner MAY allow an extension in the quote: `plan.extend_ms` — how much longer the vehicle may be kept.
  Without the field there is no extension.
- The renter signs the fact `extended { until }`. `until` is no later than the end of the booking plus `extend_ms`. The
  owner signs the same fact if the vehicle is free on those days and the extra days are covered by the deposit. The
  price per day is the same as in the booking.
- The joint fact (`agree`) moves "no return" to `return_ms + extend_ms`. Without a joint fact the deadline stays as it
  was.
- The fee for the extra days is `overtime` from the return act, out of the deposit. No new lock needs to be calculated.
- Longer than `extend_ms` allows, or more expensive than the deposit — a new booking.

## Post-return fine
- A fine (camera, parking) reaches the vehicle's owner after the return. Within `claim_ms` the owner submits the fact
  `fine`. The fact contains the digest of the fine document (`about`), the document itself stays with the owner.
- The renter collects the document from the owner (`rental.fine { agreement }`) and checks it:
  - the document is signed by an organization with the claim `traffic_authority` — the right to issue fines;
  - the digest matches the fact;
  - the plate is the one in the booking;
  - the time of the violation is between the handover act and the return act;
  - the amount is in the currency of the deposit.
- If everything matches, the renter submits `fine_settled` with the hidden field `deposit`: the surcharge by the act
  plus the fine. The deposit is released at once, the remainder is returned to the renter. If something does not match,
  there is a dispute and the arbiter decides. While there is a `fine` without `fine_settled`, the deposit is not
  released by itself.

## Payment (plan `rental/v0`)
- **Fee** (`rent`) — to the owner from the lock. The amount comes from the arbiter's ruling, otherwise from the return act
  (not more than the locked amount, the remainder goes to the renter). It is released:
  - after a confirmed return;
  - on no return;
  - by the arbiter's ruling.
- **From the deposit** — to the owner. The amount comes from the arbiter's ruling, otherwise from the renter's
  `fine_settled`, otherwise `overtime` from the return act (usually 0); on no return, the whole deposit. It is released:
  - `claim_ms` after a confirmed return without a damage claim, a fine or a dispute;
  - by acknowledging the fine (`fine_settled`);
  - on no return;
  - by the arbiter's ruling.
- **No return** — by `return_ms` (with an extension — `return_ms + extend_ms`) there is no confirmed return and no
  dispute.
- **Not handed over** — by `handover_ms` there is no confirmed handover: everything is returned to the renter.
- **Cancellation** by the renter before handover is free.
- **Arbiter's fee** — from the deposits: the owner posts the guarantee at once, the renter when opening a dispute. The
  loser pays. Without a dispute the fee is cancelled.

## Meeting proof with an act
A meeting token (spec 05, ADR 0012) MAY contain `about` — the hash of what is being confirmed. Then the fact MUST
contain the field `about` with the same value, and the network MUST check this. In this way the renter's signature covers
the handover act and the return act. The meeting challenge carries the same `about`; the renter's device MUST confirm it
only if the renter has already checked this act (photos, mileage, amounts) — a substituted act will not be confirmed
(ADR 0026).

## Deferred
- Delivery to the client.
- Insurance beyond the deposit.
- A fine greater than the deposit, several fines for one rental.
