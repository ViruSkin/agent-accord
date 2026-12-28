# Profile `stay` — hotels: a stay by the night (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0077-domain-stay.md`. Implementation: `accord-node/examples/stay/` (host),
`accord-agent/examples/stay/` (guest), `accord-indexer/examples/stay-indexer/` (catalog),
`accord-verifier/examples/stay-registry/` (registry of guests, hotels and the property registry), end-to-end test
`accord-e2e/test/stay.test.ts`.

A hotel, a guesthouse, an apartment, a room in a private home — by the night. A stay longer than a month is the `lease`
profile. The core does not change: cancellation rules are plan lines with deadlines, check-in and check-out are on-site
handovers (ADR 0076), the key is a document (section 09).

## Roles
| Role | Who | Acts through |
|---|---|---|
| `guest` | Guest: a person | Agent; the guest's device confirms meetings and opens the door |
| `host` | Host: a hotel or a private individual | The host's node |
| `arbiter` | Arbiter — mandatory, common to the parties, drawn by the network after a dispute (spec 06); not a role of the agreement | The arbiter's node |

## Passports and documents
- **The right to accept guests** — one of two, in the quote:
  - the organization's passport with the claim `lodging_license` from the registry of its jurisdiction (`credential`);
  - a title document `property.title` for this place (`title`, field `property`, and also `kind`, `description`;
    see [property](../property/README.md)), signed by the title registry (`title_registry`), whose holder is the host.
  The guest's agent MUST check one of them and MUST NOT book without this right.
- **Guest** — a person's passport. Registration required by law is a passport disclosing only the fields from the quote
  (`requires.fields`), in the agreement terms (`guest_credential`), sealed for the host. The agent MUST NOT disclose
  fields beyond those named; the host MUST NOT demand a passport on site.
- **Digital key** `stay.key` — a document held by the guest `{ booking, room, from, until, access }`, signed by the host;
  `access` is sealed for the guest's key. It is issued at check-in and revoked at check-out (`document.revoke`, section 09
  §Revocation). The door opens on presentation of the key over the near channel; the host's lock MUST NOT open with a
  revoked key or outside `from`–`until`.

## Catalog (indexer schema `stay`)
- `stay.property` (key — `property`): name, kind (`hotel` | `guesthouse` | `apartment` | `room`), place, amenities.
- `stay.room` (key — `code`): room type — the place `property`, capacity `capacity`, beds `beds`, floor area,
  price per night "from" `price_from`, `location`.
Only the host knows the free dates.

## Booking
1. **Quote** `{ room, checkin, nights, guests }` — `checkin` is the arrival time (ISO):
   - the price `price` is sealed for the parties: `{ night, nights, taxes: [{ name, amount }], total, deposit, bond }`;
     `total = night × nights + Σ taxes`. The host MUST NOT charge anything on site beyond `total`, except the deposit;
   - cancellation rules `cancel: [{ until_ms, refund_bp }]` — up to 3 steps, `until_ms` increases, `refund_bp` decreases
     and is greater than 0; steps whose deadline has passed are not included;
   - periods `timing { checkin_ms, noshow_ms, checkout_ms, claim_ms, grace_ms }`. All plan periods count from the payment
     lock; the host converts the arrival time into them as of the moment of the quote (if the lock happens later, the
     deadlines shift in the guest's favor);
   - `credential` (and `title` for a private individual), `requires.fields`, arbiters and the ceiling, `deal_key`,
   `pay_to`. The guest's agent MUST check the host's right, the sum of the price lines, and that `deposit` is greater
   than `night`.
2. **Agreement**: roles `guest`, `host`, with an arbiters' lot. The guest locks the lines for the stay (one per step) and
   makes the deposit in two lines: one night (for overstaying) and the rest (for damage). The host checks the plan, the
   price of the lines and the passport, and posts the **host bond** `bond` (not less than one night) and the guarantee of
   the arbiter's fee.
3. **Cancellation** — the guest's fact `cancel` before check-in. The lines of the steps whose deadline has not passed
   return to the guest at once; the rest goes to the host. The host bond and the guest's deposit are returned.
4. **Check-in** — an on-site handover (ADR 0076): the guest collects the **check-in act**
   `{ kind: 'checkin', room, room_type, photos, at }` with the message `stay.act { agreement }`. The agent MUST compare
   `room_type` with the booking and confirm the meeting over the near channel only over the hash of the act. The host's
   fact `checked_in` carries `about` and `cosign`.
5. **Claim period** `claim_ms` after check-in: the wrong room type or a room not as in the catalog — a dispute
   `disputed`. Without a dispute the payment for the stay goes to the host.
6. **No rooms left** — the host's fact `walked` before check-in: the whole payment for the stay goes to the guest, the
   host bond goes to the guest.
7. **No-show** — by `noshow_ms` there is no check-in, cancellation, refusal or dispute: the payment for the stay goes to
   the host, the deposits are returned.
8. **Check-out** — an on-site handover: the **check-out act** `{ kind: 'checkout', room, photos, at }`, the fact
   `checked_out` with a meeting. The guest's deposit is returned after `claim_ms` without a dispute; damage is covered
   only through a dispute opened by the host within this period and the arbiter's ruling. If there is no check-out by
   `checkout_ms + grace_ms` and no dispute, the "night" line of the deposit goes to the host.
9. **Dispute** — the fact `disputed` by either party; the ruling `ruling`: `stay_0`…, `bond`, `overstay`, `damage` (hidden
   amounts), `forfeit`, `reason`.

## Payment (plan `stay/v0`)
Lines (`PAYOUT`):
- **stay** — a non-refundable line (`total − ⌊total × refund_bp₁ / 10 000⌋`, if it is greater than 0) and one line per
  step: `⌊total × refund_bpⱼ / 10 000⌋ − ⌊total × refund_bpⱼ₊₁ / 10 000⌋`. To the host — after check-in and
  `claim_ms` without a dispute, on a no-show, on a late cancellation (a step line — if the cancellation came after its
  deadline; the non-refundable line — on any cancellation) or by the ruling. To the guest (the line is cancelled) — on a
  cancellation before the step's deadline and on a walk;
- **host bond** — to the guest on `walked` before check-in or by the ruling; returned to the host on check-in,
  cancellation, no-show;
- **night from the guest's deposit** — to the host on overstaying or by the ruling; **damage from the guest's deposit** —
  to the host only by the ruling. Both return to the guest `claim_ms` after check-out without a dispute, or if there was
  no stay;
- **arbiter's fee** — from the deposits; cancelled if there is no dispute.
`refund_all` — only the host's voluntary fact `refund`.

## Deferred
- Early check-out and extension, several rooms and group bookings, payment on site, demand-based pricing, optional
  services, check-out without the host (key drop box), a gateway for AIs.
