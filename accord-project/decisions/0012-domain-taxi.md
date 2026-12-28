# 0012. Second sphere: taxi

- Status: accepted as a direction
- Date: 2026-11-25
- Extends: [0002](0002-first-domain-commerce.md), [0011](0011-own-node-list.md)

## Context
Taxi tests the core at a different rhythm: a deal lives for minutes, not days, and the car is always on the move.
Today a taxi company or an aggregator stands between passenger and driver: it matches the car, sets
the price by a demand formula, takes the payment, handles complaints. Known abuses:
- several accounts for one car or driver, and inflated reviews;
- driving up the price through the demand formula: drivers go off shift or switch off geolocation so that
  the fare rises, and the order goes to the first in the live queue;
- a false "I'm nearby" and a false "I've arrived" to start the paid waiting meter.

## Decision
1. **The "taxi" sphere, profile `taxi/v0`** (`accord-protocol/spec/domains/taxi`).
2. **The node is the car.** A car has its own did and a passport of kind `vehicle`: number plate, VIN, taxi license,
   roadworthiness inspection. The car's owner is the driver (self-employed) or a fleet. A driverless car is the same
   kind of car.
3. **The driver is the "who is driving" statement: a shift.** The driver signs with their own key the statement "I am
   driving such-and-such a car from … to …" and attaches their passports: the permit to drive a taxi and the medical
   check for this shift (a short-lived passport). The car shows the shift in every quote. A driverless car has an
   autopilot permit in the car's passport instead of a shift.
4. **Reputation anchor.** Reputation is counted not by did (one can create any number of those) but by an anchor:
   - for a driver it is a **pseudonym from a document issued once in a lifetime** (a taxpayer number, a social insurance
     number or a national id). The verifier obtains it when checking the documents;
   - for a car it is from the VIN.

   The pseudonym is a hash of the document with the sphere's secret key held by the accreditor:
   `HMAC(K_taxi, country ‖ number)`. A plain hash will not do: there are few numbers and they can be brute-forced. Each
   sphere has its own key, so a driver from taxi cannot be linked to the same person in another sphere. The passenger
   does not see the name, but all the rides of one driver add up to one history, however many dids they create.
5. **Live availability over a permanent connection.** The car keeps a socket open to the taxi indexer and
   reports when its area or status (free, busy) changes. There are no timers. If the connection
   closes, the car is not in search. The area is coarse; only the car's own passenger sees its exact location.
6. **The price is fixed before the ride.** Two modes, chosen by the passenger:
   - **tariff:** the route and distance are given in the request, and each car computes the price by its own tariff;
   - **haggling:** the passenger names a price, and cars agree or name their own.

   The agreement holds the final amount, and that is what is locked. There is no meter. There is no demand formula at all:
   switching off geolocation raises nothing for anyone, and there is no live queue — the order goes to the car
   the passenger chose.
7. **The pickup ETA is an obligation.** The car names it in the quote. If it does not arrive by the deadline, the
   passenger gets everything back, and the car pays a penalty from its deposit. The deadline is a one-shot trigger.
8. **Meeting proof.** Boarding is confirmed by the passenger's signature obtained next to the car:
   the passenger shows a QR code, the car scans it. Without it "arrived" is only the car's statement, and
   the passenger can dispute it. There is no paid waiting in `taxi/v0`: free waiting is
   fixed, and the no-show fee is small and capped.

## The arbiter is a court for all disputes
In taxi the arbiter is like a court: common to the passenger and the car, drawn by lot; its ruling releases any payout
of the ride, and the loser pays. In v0 a disputed arrival is resolved without it (everything goes back to everyone).

## Collusion
Collusion cannot be forbidden by technical means. If all the cars in an area have agreed on a price, the passenger sees
only high prices. The defense is an open market: cars from neighboring areas, other fleets,
driverless cars. The agent also remembers what such a ride used to cost.

## Consequences
- The taxi company is not needed as an intermediary. It remains as an owner of cars, while its role of matching cars
  passes to the taxi indexer.
- The core and the network change, and this tests how extensible the core is:
  - a new kind of passport, `vehicle` (09);
  - an anchor in the passport and reputation computed by anchor (07);
  - the condition "the fact is also signed by the other party" in the payment plan (05);
  - meeting proof (see below).
- The project rule "commerce only" is replaced by "commerce and taxi".

## Meeting proof — a common standard
Adopted in two spheres: boarding a taxi and "delivered" in commerce. In commerce the payout by deadline now happens only
with a "delivered" carrying the buyer's code: a false "delivered" no longer triggers a payout. Meeting codes for all
current deals are on the person's private page in the gateway.

### As it was conceived
The same technique is useful to a courier: a "delivered" with the recipient's signature obtained nearby removes the
"nothing was brought" dispute. So the format is made common rather than taxi-specific:
- a signature with the role's key in the deal over (deal, random number, time);
- the way of transfer is a QR code in v0. NFC, RFID and Bluetooth come later.

The customer has an agent, not a separate program. So the agent shows the QR: as a picture or a link.
The other party's node scans it.

## Deferred
- A meter, paid waiting, pre-orders for a set time, shared rides.
- Passenger insurance.
- Checking that the person at the wheel is the one named in the shift.
- A pseudonym without revealing the number to the accreditor (OPRF).
- NFC, RFID and Bluetooth for meeting proof.
