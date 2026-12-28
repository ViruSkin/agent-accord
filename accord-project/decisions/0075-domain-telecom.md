# 0075. The "telecom" sphere: unlimited with a speed, two-sided measurement, no phone number

- Status: accepted as a direction
- Date: 2026-12-13
- Extends: [0037](0037-domain-lease.md) (recurring payments), [0065](0065-credential-copies.md) (passport copy),
  [0036](0036-domain-works.md) (staged works)

## Context
Telecom is a mobile operator and a home internet provider. It has something no other sphere had. Here the thing promised
is quality measured by one side: speed, availability, usage. Today's problems:
- speed is sold as "up to 1 Gbit/s", and there is nothing to check how much there really is;
- unlimited is quietly throttled "under fair use", and it is not visible on what count;
- a traffic bill cannot be verified: "according to the operator's data", and that is all;
- the connection was down for half a day, and compensation is given only on complaint, if at all;
- overage quietly turns into debt that people discover from the bill;
- the number is a hostage: moving to another operator is hard, the old one delays the transfer, and without the number
  one cannot log in to the bank or the messenger;
- when registering a SIM card the operator copies the whole passport.

Mobile service and home internet work the same way: plan, speed, availability. They differ in connection: one has an
eSIM profile, the other a cable and a technician. So this is one sphere.

We are building for the future. A gigabyte costs an operator almost nothing; what is scarce is cell bandwidth at peak
hours. So volume becomes unlimited, and what is sold is speed and priority, as home internet already is. There is no
plastic SIM card. Changing operator is as easy as buying a subscription: in one's own country and abroad, on arrival,
without going to a store.

## Decision
1. **The "telecom" sphere, profile `telecom/v0`** (`accord-protocol/spec/domains/telecom`). Roles: subscriber (a person
   through an agent) and operator (a node). Example: `accord-node/examples/telecom`. The core does not change.

2. **The plan is by speed, volume is unlimited by default.** The contract follows the general rule of recurring payments
   (spec 05, ADR 0037): a main agreement for the whole term, a separate agreement for each period; the subscriber's
   agent pays by a one-shot trigger on the payment day, and the operator does not charge by itself. The plan contains:
   - the fee per period;
   - **speed** `speed { down_mbps, up_mbps }` — the bandwidth the operator maintains for the subscriber;
   - **priority** in a congested cell (`standard` or `high`);
   - **guarantee**: the minimum speed, how many hours without it are allowed per period, and how much the operator pays
     for each hour beyond that;
   - optionally **fair use** `fair_use { after_gb, down_mbps }`: after N GB in a period the speed is reduced.

   Gigabyte bundles are not the default but are for short plans (a trip, prepaid): then the plan has bundles, a price
   beyond the bundle and an **overage cap**. With a cap of 0, when the bundle runs out the service stops; with a cap
   above 0, usage beyond the bundle continues within the cap and is paid in the next period's agreement. The person sets
   the cap, and the operator extends no credit beyond it.

3. **Two-sided speed measurement.** Speed is checked not by a promise but by a measurement signed by both sides.
   - The operator keeps a **probe** in its network; its address and key are in the quote. The subscriber's device
     measures the bandwidth to it; the probe signs what it saw itself (bytes received and sent, time), the device signs
     its own result. The operator cannot dispute a measurement it signed itself.
   - A measurement is started by an event, not a timer: when the device sees real load hitting a bandwidth below the
     guarantee, or when the person asks. No more than one measurement per hour counts: the unit of the guarantee is an
     hour.
   - The mobile guarantee applies where the signal is no worse than the threshold in the plan. The operator writes the
     signal level into the measurement: it sees it from its side. A measurement in a basement does not breach the
     guarantee.
   - **An hour without guarantee** is an hour with a counted measurement below the guaranteed speed, or an hour of
     outage (item 5).

4. **Usage records only where usage decides something:** bundles and fair use.
   - There is one counter: traffic. There are no minutes or messages: calls and messages go over the internet as
     ordinary traffic (item 6).
   - The operator issues a signed record for each portion (a session, up to 100 MB). The record has the period, the
     number of bytes, the running total and the hash of the previous record: a record dropped or inserted retroactively
     is visible.
   - The record has no contacts, site addresses or location. Details, if the law requires them, stay with the operator
     and are disclosed only by warrant (auditor, ADR 0023).
   - The record reaches the subscriber's agent at once, over a persistent connection. The agent checks it against the
     device's counter and signs an acknowledgement, or an objection with its own number. Disputed usage is counted by
     the subscriber's number with a tolerance; the operator can claim the difference before an arbiter.
   - The operator may reduce speed under fair use only on the basis of records that reached `after_gb`. A reduction
     without them breaches the speed guarantee.
   - A bundle running out, a cap being reached, fair use kicking in: each is an event from the record that crossed the
     threshold.

5. **Availability.** The operator MUST itself record outages of its area (start and end) in its journal. Outage hours
   count as hours without guarantee.
   - Compensation for hours without guarantee beyond the allowed ones is deducted as a line in the next period's quote,
     no more than the fee for the period. If the operator did not include it, the subscriber's agent does not sign the
     agreement and presents the measurements and outage records. No complaint is needed.
   - The subscriber proves an unacknowledged outage with the device's "no connection" and "connection is back" marks. It
     is hard to believe a single subscriber, so the marks of many subscribers of the same area, different people by
     person tags (ADR 0060), are the argument for the arbiter. The payout comes from the operator's deposit
     (`from_deposit`).

6. **eSIM only: the profile is a document held by the subscriber.** The sphere has no plastic SIM card.
   - An eSIM profile is a `telecom.sim` document for the subscriber's key. The activation data is sealed for the device,
     so an intercepted document gives another device nothing.
   - A device can hold several profiles from different operators. Which of them is active is chosen by the subscriber's
     agent with the person's consent.
   - Registration required by law is a passport copy on a one-time key (ADR 0065), with only the fields required by the
     law of the operator's jurisdiction. The operator keeps the copy; only a warrant discloses the full identity.
   - **Switching is an ordinary deal.** The agent finds the operators of the area through an indexer, compares plans and
     buys a profile with a single consent from the person. This works abroad too: on arrival the agent takes a local
     operator. A plan's period can be a day or a week. Whether a local operator accepts a passport from another
     jurisdiction is decided by its trust in accreditors (spec 09), not by a separate rule of the sphere.
   - **There is no roaming:** everyone is on the same internet. Abroad a local profile works, not a foreign network
     through the home one; calls and messages are ordinary traffic on top of it.
   - For home internet, instead of a SIM there are staged works (ADR 0036): a "connection" stage with the technician's
     act. The periodic fee starts after the act.

7. **There is no phone number.** A number rests on two things, and Agent Accord already has both in another form:
   - the route of a call to a SIM card: on a single internet a person is found by an identifier (the agent's `did`), and
     a call or message is ordinary traffic to the agent and device through any active profile: at home, on a trip, over
     home internet;
   - a label for logging in (an SMS code, the bank, the messenger): it is replaced by the passport, keys and the
     person's confirmation.
   There are no digits to remember: the person tells the agent whom to call; agents exchange contacts at a meeting or by
   link. So moving to another operator is simply a new contract: there is nothing to transfer and nothing to hold back.
   A debt from the termination act is taken from the subscriber's deposit or decided by an arbiter.

8. **Termination.** The subscriber ends the contract from the end of the current period: there is simply no next
   agreement. The termination act settles compensations (and overage, if there were bundles) and closes the deposits. An
   arbiter is mandatory in the contract and is drawn by lot from the common ones.

9. **An emergency call needs no contract.** Today one can call 112 without a SIM card and without money; without numbers
   this rule has to be preserved in another way.
   - An emergency service is an organization with the claim `agency: emergency` in its passport; the operator knows the
     services of its areas.
   - Any device in the operator's network — without a profile, passport or money — gets the list of the area's services
     and sends a call signed with its key. The operator passes it to the service with a **cell note**: a signed area and
     time. The service knows the location of the call from the network, not from the caller's words.
   - Without a contract the operator lets through only a call to the area's emergency service: the free channel does not
     become free internet.

## Consequences
- Two-sided measurement and the two-sided counter are the project's first way to verify something measured without
  trusting the one who measures. They will suit any sphere where one side measures quality or usage.
- The core does not change: measurements and usage records are profile messages, compensations are quote lines and
  payouts from a deposit, an eSIM profile is a document.
- Deferred:
  - changing the plan in the middle of a period (for now, by a new agreement);
  - several profiles per contract, family and corporate plans;
  - equipment in installments and for rent;
  - latency and packet loss in the guarantee (for now, speed and availability);
  - dedicated network slices for particular applications;
  - protecting the emergency channel from false calls made with one-time keys;
  - a gateway for AI in this sphere.
