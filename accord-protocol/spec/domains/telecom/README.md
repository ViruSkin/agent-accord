# Profile `telecom` — telecom: a mobile operator and home internet (v0)

Status: draft v0, implemented (end-to-end scenarios — `accord-e2e`). Decision —
`accord-project/decisions/0075-domain-telecom.md`. Implementation: `accord-node/examples/telecom/` (operator),
`accord-agent/examples/telecom/` (subscriber), `accord-indexer/examples/telecom-indexer/` (catalog),
`accord-verifier/examples/telecom-registry/` (registry of subscribers and operators), end-to-end test
`accord-e2e/test/telecom.test.ts`: mobile service, home internet with a connection act, an emergency call
(`accord-node/examples/telecom/emergency.ts` — the service).

A plan sells speed; the volume is unlimited by default. Quality is measured by one side only, so what is new for spheres
is the **two-sided measurement** of speed (signed by the operator's probe and the subscriber's device) and the
**two-sided meter** of usage (for packages and fair use). The core does not change: period payments follow section 05
§Recurring payments, compensation and debts are payouts from deposits, the eSIM profile is a document (section 09).

eSIM only: the profile has no plastic SIM card.

## Roles
| Role | Who | Acts through |
|---|---|---|
| `subscriber` | Subscriber: a person | Agent; the subscriber's device (phone, router) keeps its own meter |
| `operator` | Operator: a mobile operator or a provider | The operator's node |
| `arbiter` | Arbiter — mandatory in the contract, common to the parties, drawn by the network after a dispute (spec 06); not a role of the agreement | The arbiter's node |

## Passports and documents
- **Operator** — an organization passport with the claim `telecom_license` from the registry of its jurisdiction. The
  subscriber's agent MUST check it in the quote.
- **Subscriber** — a person's passport (`human`, `anchor` of the sphere `telecom`). Registration required by law is a
  passport disclosing only the fields the operator named in the quote (`requires.fields`), in the agreement terms
  (`subscriber_credential`), sealed for the operator. The agent MUST NOT disclose fields beyond those named. Whether the
  operator accepts a passport of another jurisdiction is decided by its trust in accreditors.
- **There is no phone number.** A person's address is their identifier (the agent's `did`), it does not depend on the
  operator. Calls and messages are ordinary traffic to the agent and the device through any active profile. To switch to
  another operator is to conclude a contract with it; there is nothing to port.
- **eSIM profile** `telecom.sim` — a document held by the subscriber `{ plan, agreement, activation }`. `activation`
  (the profile activation data) is sealed for the device key from the agreement (`device`). Signed by the operator.
  When the contract ends the operator revokes the profile: `document.revoke` (section 09 §Revocation).

## Catalog (indexer schema `telecom`)
- `telecom.operator` — name, country, kind (`mobile` | `home`).
- `telecom.plan` (key — `code`): kind, coverage area (`zone`), period `period_ms` (day, week, month), fee
  `fee` and:
  - `speed { down_mbps, up_mbps }` — the subscriber's bandwidth; `priority` — `standard` | `high`;
  - `guarantee { min_down_mbps, min_up_mbps, min_signal?, free_hours, per_hour }` — the minimum speed (for mobile
    service, with a signal not worse than `min_signal`, dBm), the allowed hours without guarantee per period, the
    compensation per hour beyond them;
  - `fair_use?` `{ after_gb, down_mbps }` — after `after_gb` in a period the speed is not below `down_mbps`;
  - `allowance_mb?` — a data package, MB; without the field, unlimited. With a package — `overage_per_mb` (the price of
    an MB beyond the package in the currency of `fee`; 0 or no field — the package cannot be exceeded) and the maximum
    overage cap `max_cap`.
  - There is a single meter — data traffic. There are no calls and messages as separate services: they are ordinary
    traffic over the profile.

## Contract
1. **Quote** `{ plan, periods, area }`:
   - `area` — the subscriber's area: for home internet, the connection point; for mobile service, the home area of the
     zone;
   - the plan terms are as in the catalog, the price is sealed for the parties (`price`);
   - `requires.fields` — passport fields required by law;
   - the probe `probe { url, key }` — in the operator's network;
   - the meter tolerance `tolerance_bp` (basis points, not more than 500), if there are packages or `fair_use`;
   - the start `from`, periods `timing { activate_ms, period_ms, claim_ms, hour_ms }`; `hour_ms` is the guarantee unit,
     an hour (3 600 000);
   - deposits: the operator's `operator_deposit` (for compensation; not less than `fee`, the maximum compensation per
     period), the subscriber's `subscriber_deposit` (only with packages, not more than `max_cap`; otherwise 0);
   - the operator's passport `credential` (with `telecom_license`), arbiters and the ceiling, `deal_key`, `pay_to`.

   The subscriber's agent MUST check that the fee and prices are not higher, and the speed and guarantee not lower, than
   in the catalog, and that the operator's license is from the registry.
2. **Agreement**: roles `subscriber`, `operator`, with an arbiters' lot. The terms contain `device` (the device key), the
   **overage cap** `cap` (with packages; not more than `max_cap`; set by the person), the passport. The subscriber locks
   the fee of the first period and makes its deposit, the operator makes the deposit for compensation and posts the
   guarantee of the arbiter's fee.
3. **Connection** — the operator's fact `activated`, `about` is the digest of the eSIM profile. The agent collects the
   profile (`accord.document.fetch`), checks it against the digest and gives it to the device. The fee of the first
   period goes to the operator. Home internet: instead of a profile there is a **connection act**
   `{ kind: 'connect', area, photos, at }`. The subscriber collects it with the message `telecom.act { agreement }` and
   confirms the meeting with the technician over the near channel (05 §Meeting) over the hash of the act; the agent MUST
   check `area` against its own address. In the payment plan `activated` for home internet comes with a meeting
   (`cosigned`, `near`) — an on-site handover (ADR 0076). If connecting takes longer than `activate_ms`, everything goes
   back.
4. **Periods** `k = 1…periods−1` — by 05 §Recurring payments. On the day `from + k·period_ms` the subscriber's agent
   requests a quote `{ telecom, period: k }` and concludes the period's agreement (roles `subscriber`, `operator`):
   - the period fee `fee`;
   - the line `overage` for period `k−1` (§Usage; only with packages);
   - the line `compensation` for period `k−1` (§Hours without guarantee) — subtracted, not more than `fee`;
   - the total `fee + overage − compensation`, the money goes to the operator at once.

   The agent MUST recompute `overage` and `compensation` itself and MUST NOT sign the agreement if they do not
   match: in that case, the fact `disputed` in the main agreement. `periods` may be omitted (until cancelled): renewal is
   by the person's consent, as in `media` (ADR 0017).
5. **End** — the subscriber's fact `ended`: the contract ends at the end of the current period, there is no next
   agreement. Exactly at the end of the period (a one-shot trigger; without `ended`, at the end of the term `periods`)
   the operator records the **closing act** — the fact `closing { period, hours }` with the hidden amounts
   `compensation` and `overage` (only with packages), opened to both parties. The agent MUST recompute the hours and
   amounts itself: if they match — the fact `closing_ok`, if not — `disputed`. The operator gets `overage` from the
   subscriber's deposit, the subscriber gets `compensation` from the operator's deposit. Then the operator revokes the
   eSIM profile and sends the subscriber of the stream `telecom.closed`.
6. **Dispute** — the fact `disputed` by either party; the disputing party deposits the arbiter's fee. The ruling
   `ruling`: `to_operator` (from the subscriber's deposit), `to_subscriber` (from the operator's deposit), `forfeit`,
   `reason`.

## Subscription
`telecom.watch { agreement, after? }` — a persistent connection from the agent to the operator. The first event is
`telecom.watching`, then the records after `after` and all outages. After that `telecom.usage`, `telecom.threshold`,
`telecom.outage` and `telecom.closed` arrive as soon as they appear. There is no polling. An agent that lost the
connection reconnects and receives what it missed since the last `seq`.

## Speed
- The operator's **probe** accepts `telecom.probe { agreement, nonce, dir: 'down' | 'up' }` from the device in the
  agreement (`device`) and sends or receives a stream for 10 seconds. It then signs a **measurement**
  `telecom.probe.result { agreement, nonce, dir, bytes, ms, mbps, signal?, area, at
  }`: what it saw itself. `signal` and `area` are filled in by the operator: it sees the signal level and the area from
  its side. The device signs the same measurement with its key, with its own `mbps` — this gives a measurement by both
  sides.
- The probe MUST NOT refuse the device from the agreement more often than once an hour per direction and MUST NOT give
  it a better stream than usual: the measurement takes the same path as all the subscriber's traffic.
- A measurement is started by an event: the device sees that real load has hit a bandwidth below the guarantee, or the
  person asks for it. There are no measurements by timer. One measurement per direction counts per hour — the worst.
- A measurement **violates the guarantee** if the lower of the two speeds (the probe's and the device's) is below
  `min_down_mbps` or `min_up_mbps`, and for mobile service also `signal` is not worse than `min_signal`. After fair use
  (`fair_use`, by the records) the guaranteed speed is `fair_use.down_mbps`.
- The agent sends measurements to the operator at once: `telecom.probe.claim { agreement, results }`; the operator replies
  `telecom.probe.claimed`. The operator cannot contest its own signed measurement, only the device's signature.

## Usage
Usage records are needed only if the plan has packages or `fair_use`; an unlimited plan without `fair_use` has none.
- **Usage record** `telecom.usage` — signed with the operator's key:
  `{ agreement, period, seq, amount, total, prev, at }`. `amount` is a portion of traffic in bytes, `total` is the
  running total for the period, `prev` is the hash of the previous record (for the first record of a period, the hash of
  the last record of the previous period or `null`). A portion is a session or a volume of no more than 100 MB.
  - The record contains NO addresses, correspondents or location. An operator required by law to store them keeps them
    on its side; disclosure is only by warrant (section 11 §Warrant).
  - The operator MUST NOT charge for usage without a record, nor for any usage beyond the overage cap. On reaching the
    cap it MUST stop the service beyond the package: from its own records of the period it computes how much more the
    package and the cap `cap` can hold, and trims the last portion to the remainder. The record that reaches the cap is
    the last one, with the threshold `cap`. Without a price beyond the package, the limit is the package itself.
- **Reply to a record** `{ agreement, seq, record, ok, own? }` — signed by the subscriber's agent (`record` is the hash
  of the record). The agent checks the record against the device's meter: `ok: true` if the total differs by no more
  than `tolerance_bp`, otherwise `ok: false` and `own` — its own total. The agent sends replies at once:
  `telecom.usage.ack { agreement, acks }` → `telecom.usage.acked { accepted }`.
- Records without a reply do not go into the bill. The operator MAY withhold usage beyond the package while earlier
  records have no reply.
- The **overage bill** for a period is computed from the last record with a reply: if confirmed, `billed` = its `total`;
  if contested, `billed = min(total, ⌊own × (10 000 + tolerance_bp) / 10 000⌋)`. Then
  `overage = min(cap, ⌈max(0, billed − package) / 1 MB⌉ × overage_per_mb)`, 1 MB = 10⁶ bytes. The operator MAY claim the
  difference between the records and `billed` from the arbiter; the arguments are the records and acknowledgements of
  both sides.
- **Fair use.** The operator MAY reduce the speed under `fair_use` only after the record at which the traffic
  total reached `after_gb`. A reduction without it is a violation of the speed guarantee (§Speed).
- **Threshold** `telecom.threshold { reached: 'allowance' | 'cap' | 'fair_use' }` — the operator sends it together with
  the record that crossed the threshold. The agent tells the person.
- The person changes the **overage cap** themselves: `telecom.cap { agreement, cap }` from the subscriber's agent (not
  more than `max_cap` and the subscriber's deposit), it takes effect at once; the operator confirms with
  `telecom.cap.set`. A raised cap opens the service beyond the package again in the same period.

## Hours without guarantee
- **Outage** `telecom.outage { areas, from, to? }` — a record in the operator's journal, open, without subscribers. The
  operator MUST record the start of an outage in an area as soon as it knows of it, and the end when it is over. Those
  subscribed receive it through `telecom.watch`.
- **Hour without guarantee** — an hour with an acknowledged outage in the subscriber's area or with a measurement that
  violates the guarantee (§Speed). An incomplete hour counts as a whole one, and one hour counts once even if it
  contains both an outage and a slow measurement.
- **Compensation** for a period: the hours without guarantee beyond `free_hours` multiplied by `per_hour`, but not more
  than `fee`.
- **Unacknowledged outage.** The subscriber's device signs marks `telecom.down { from, to }` when the connection has
  returned. The agent opens a dispute with them. Marks from many subscribers in the same area — different people by
  their person tags (section 12) — are an argument for the arbiter. The payout comes from the operator's deposit.

## Payment (plan `telecom/v0`)
- **First period** — to the operator on connection (`activated`) or by the arbiter's ruling.
- **From the subscriber's deposit** (`from_deposit: subscriber`) — to the operator, `overage` from the closing act, once
  the claim period `claim_ms` has passed without a dispute; otherwise by the arbiter's ruling.
- **From the operator's deposit** (`from_deposit: operator`) — to the subscriber, `compensation` from the closing act or
  by the arbiter's ruling.
- **Arbiter's fee** — from the deposits; cancelled without a dispute.
- **Everything back** — if there is no connection by `activate_ms` and no dispute.
- **Period plan** — one payout to the operator, released at once (`deadline: 0`).

## Emergency call
- **Emergency service** — an organization with the claim `agency: emergency` in its passport. The operator MUST check
  the service's passport before letting calls through to it, and knows which areas it serves.
- A call needs no contract, passport or payment, and may come from any device key. The operator MUST accept it from any
  device in its network:
  - `telecom.emergency.services { area }` → `{ services: [{ did, name }] }` — the services of the area;
  - `telecom.emergency { area, call }`, where `call` is an envelope `emergency.call { text }` signed by the device and
    addressed to the service. The operator passes it to the service together with a **cell note** — signed by the
    operator, `{ operator, caller, call, area, at }` — and returns the service's reply `{ answer }`, signed by the
    service.
- Without a contract the operator MUST NOT let anything through except a call to an emergency service of the area: the
  free channel is not ordinary internet access.
- The service MUST check the caller's signature and the cell note: it knows the place of the call from the network, not
  from what is said. The device MUST check that the reply is signed by the service.

## Deferred
- Changing the plan in the middle of a period (currently by a new contract), several profiles and family plans, equipment.
- Latency and packet loss in the guarantee, dedicated network slices for applications, accounting for outages by the
  device's location when travelling within one's own country, a gateway for AIs.
- Protection of the emergency channel against false calls from one-time keys.
