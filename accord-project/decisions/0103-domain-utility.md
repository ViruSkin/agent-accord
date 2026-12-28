# 0103. The "utilities" sphere

- Status: accepted
- Date: 2026-12-18
- Extends: [0037](0037-domain-lease.md) (recurring payments), [0075](0075-domain-telecom.md) (verifying what is
  measured)

## Context
Utilities are electricity, water, gas and heat for a metering point. Today:
- the bill is issued by the supplier itself: "according to the supplier's data", and there is nothing to check it with;
- the regulator sets the price, but it cannot be checked on the bill: any price can be charged;
- readings are passed on by hand, and are mixed up and faked by both sides;
- a meter's verification expires unnoticed, and then charges are made retroactively at the consumption norm;
- overpayments and debts are sorted out through reconciliations and complaints.

## Decision
1. **The "utilities" sphere, profile `utility/v0`** (`accord-protocol/spec/domains/utility`). Roles: subscriber (a
   person through an agent), utility supplier (a node), arbiter. Example: `accord-node/examples/utility`. The core does
   not change.
2. **The meter itself signs the reading.** The meter has its own key; it counts consumption as a running total and signs
   the reading with a number and a time. The figure is measured by neither the supplier nor the subscriber: both sides
   see the same meter signature, and there is nothing to argue about. The meter cannot sign someone else's reading or an
   old one.
3. **Meter verification is a laboratory's document.** A laboratory (an organization with `metrology_lab`) issues the
   subscriber a document for the meter: the meter's key, the resource, the metering point; the document's term is the
   verification term. The supplier connects only a meter with a valid verification.
   - The end of the verification is a one-shot trigger at the agent: the person is told at exactly that moment, not by
     the bill.
   - A reading after the end of the verification is not accepted: such a period goes by the consumption norm.
   - A new verification goes to the supplier with the next payment. If there was a gap between verifications, the
     previous reading is not trusted: the period goes by the norm, and counting starts again from the first reading
     after the new verification.
4. **The regulator sets the price by a document.** A tariff is a document from the regulator (an organization with
   `tariff_regulator`) to the supplier: resource, zone, unit price, fee per period, consumption norm. The supplier
   presents the valid tariff in every bill. The regulator's new tariff applies from the nearest bill; the supplier
   cannot set a price by its own decision: the subscriber's agent checks the regulator's signature and pays only by it.
5. **The agent pays every period itself** — by the general rule of recurring payments (spec 05, ADR 0037). The contract
   is the subscriber's deposit (two periods at the norm) and an arbiter drawn by lot; each period is a separate payment
   with a reference to the contract. At the end of the period a one-shot trigger fires: the agent takes a reading from
   the meter and asks for the bill. The supplier and the agent each calculate the bill themselves: the fee per period
   plus the consumption since the last accepted reading at the tariff price. If the bills do not match, the agent does
   not pay.
6. **Termination.** The subscriber brings the last reading; the supplier writes an act with the debt to the network: the
   fee for periods started and unpaid, and the consumption by the reading. The amount is hidden and open to both
   parties. The agent checks the debt against its own calculation: if it matches, it confirms, and the rest of the
   deposit is returned at once; if not, there is a dispute before the arbiter. If the subscriber stayed silent, the debt
   is taken from the deposit after the objection period.

## Consequences
- The core did not change: a reading is a device signature, verification and tariff are documents, payments are
  recurring payments.
- This way of verifying suits any sphere where a device measures consumption. It is enough that the device signs by
  itself and that trust in it comes from the document of whoever verified it.
- Deferred:
  - supply interruptions and recalculation for them;
  - restricting supply for debt;
  - building-wide meters and dividing common consumption;
  - several tariff zones by time of day;
  - a change of resident at the metering point in the middle of a period;
  - a laboratory check of a faulty meter in a dispute.
