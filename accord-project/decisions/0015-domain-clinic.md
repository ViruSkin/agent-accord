# 0015. Sphere: clinic appointments

- Status: accepted as a direction
- Date: 2026-11-25
- Extends: [0014](0014-holder-documents-pharmacy.md), [0013](0013-domain-rental.md)

## Context
A clinic is a sphere of services: a doctor's appointment at a set time. What matters in it:
- the patient did not come;
- the clinic cancelled or did not see the patient;
- not only the patient pays but also the insurer. The insurer has its own rules: what it covers (dentistry, not always),
  the annual limit, the patient's share.

Clinics have different rules, so the protocol does not hard-wire the figures: the clinic names them.

## Decision
1. **Profile `clinic/v0`** (`accord-protocol/spec/domains/clinic`). Roles:
   - `patient`;
   - `clinic`;
   - `arbiter` — mandatory, drawn by lot from the common ones, as in rental;
   - `insurer` — if the insurer pays.
2. **Search and time.** The clinic publishes its profile and services with the indexer: category, specialty, price,
   duration, doctors. The indexer does not store free time: it comes from the clinic's quote for a specific time.
3. **The clinic's rules are in the quote:**
   - the no-show fee;
   - the penalty if the clinic disrupts the appointment;
   - until when cancellation is free;
   - how long a latecomer is waited for;
   - the confirmation period after the appointment.

   The plan's deadlines are counted from the appointment time; each deadline is a one-shot trigger of the network.
4. **The appointment.** At reception the patient shows a meeting code — the `arrived` fact (ADR 0012). After the
   appointment come the `served` fact and an entry about the visit in the health card (a holder document, ADR 0014). The
   clinic is paid on the patient's "received" or at the deadline after `served` without a dispute.
5. **Outcomes** (the payout plan):
   - the appointment took place — the clinic gets the patient's share and the insurer's share;
   - no-show — the clinic gets the no-show fee, the rest goes back, the insurer does not pay;
   - free cancellation — everything goes back;
   - late cancellation — same as a no-show;
   - the clinic cancelled or did not see the patient by the deadline — everything goes back, plus a penalty to the
     patient from the clinic's deposit;
   - a dispute — the arbiter decides, on facts only: whether the patient came, was seen, was given the documents. Not on
     the quality of treatment.
6. **The insurer (voluntary health insurance).**
   - The policy is a document held by the patient (ADR 0014): what is covered, exclusions, the annual limit, the
     patient's share.
   - Before booking, the agent asks the insurer for a **guarantee** for a specific quote from the clinic. The insurer
     checks the policy and the service category and computes its share: the price minus the patient's share, but no more
     than what is left of the limit.
   - The shares are sealed for the patient, the clinic and the insurer. The insurer puts its share into the deal as a
     deposit; the clinic receives it by the same rules as the patient's share.
   - The insurer keeps track of the limit itself; the network does not know about it.
   - The clinic accepts only insurers from its own list.
7. In v0 the no-show fee, the clinic's penalty and the patient's share are greater than zero: a line with a zero amount
   is not needed.

## Deferred
- Tests and laboratories by referral. The mechanisms already exist: a referral is a document, a result is a document.
- Online consultations.
- Additional services at the appointment beyond the booking: a new agreement with the patient's consent.
- Rescheduling; a queue without a set time.
- An insurer that pays after the appointment on the clinic's bill rather than by a guarantee before it.
