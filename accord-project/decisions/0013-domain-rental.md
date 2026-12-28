# 0013. Third sphere: bike and car rental

- Status: accepted as a direction
- Date: 2026-11-25
- Extends: [0012](0012-domain-taxi.md)

## Context
Rental tests the core on a long deal with a return: the thing is handed out and taken back, and the deposit lives for
the whole term. Known abuses at rental shops:
- the renter's national passport is taken as security;
- on return, old scratches are passed off as new ones and the deposit is withheld;
- the deposit is not returned, or its return is dragged out;
- the renter does not return the vehicle, or returns it late.

## Decision
1. **The "rental" sphere, profile `rental/v0`** (`accord-protocol/spec/domains/rental`): scooters, motorcycles, cars.
2. **The owner is a node:** a rental shop (organization passport) or a private individual (a person's passport). A
   private node is a legitimate form: a node is a participant's program, not necessarily an organization's.
3. **Every rental vehicle has a vehicle passport** (`vehicle`) for its own key: number plate,
   license category (A, B), VIN anchor and `keeper` — the owner's did. History goes by VIN.
4. **The renter is a person with an agent.** Their passport, sealed for the owner, is in the offer:
   - license category;
   - that this is a person;
   - an anchor from a once-in-a-lifetime document (sphere `rental`).

   Nobody takes the national passport away.
5. **The deposit is in the network's escrow.** The owner names the amount in the quote. After the return the deposit
   goes back by itself. It can be withheld only for lateness confirmed by the return act, or by the arbiter's ruling.
6. **An act at handover and at return.** In the `handed` and `returned` facts the owner puts the hash of the act:
   - photo hashes;
   - mileage, fuel;
   - for a return — the charge for the actual days and the surcharge for lateness.

   The renter's meeting proof **covers this hash** (the `about` field). So the act is certified by both
   parties, and old scratches cannot be passed off as new: the handover photos are signed by the renter.
7. **Payment by time.** The charge for the declared days is locked at once. If the vehicle is returned later, each started
   day is paid extra from the deposit, according to the return act.
8. **No return.** The term and the grace period have passed, there is no return act and no dispute — the deposit and the
   charge go to the owner in full.
9. **The arbiter is mandatory** — a court for all disputes: damage, refusal to hand over or accept, the amount of the
   surcharge. It is drawn by lot from those common to the parties, as in taxi. The owner reports damage with a `damage`
   fact within the claim period after the return. A dispute stops the automatic flow, and the arbiter decides from
   there.
10. **Search** — a rental indexer with the `rental` schema: the profile of the owner and of the rental vehicle (price per
    day, deposit, category, where to pick up). The owner knows the free dates; booking goes through a quote.

## Consequences
- Meeting proof is extended with the `about` field: the signature covers not only the meeting but also what the
  parties confirm (the act). The network checks that `about` matches the field in the fact.
- Project rule: three spheres are in work — commerce, taxi, rental.

## Deferred
- Fines after return.
- Delivery of the vehicle to the customer.
- Insurance beyond the deposit.
- Extending the rental on the go.
- The value of a stolen vehicle beyond the deposit.
