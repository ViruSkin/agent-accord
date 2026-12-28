# 0112. Common facts and the "travel" sphere

- Status: accepted
- Date: 2026-12-28
- Extends: [0088](0088-domain-tours.md), [0026](0026-meeting-over-near-channel.md)

## Context
Flights, trains and coaches are where people lose the most time over money that is already theirs:
- the carrier itself decides how late it was and whether compensation is due; the passenger files a claim and waits;
- a cancelled trip means a refund "within 30 days";
- two carriers in one journey do not answer for each other: the first is late, the second ticket is lost.

A deal's facts come from its own roles. Here the fact is one for hundreds of deals, the one who knows it (the station) is
not a party to any of them, and a party that reports it has an interest in it.

## Decision
1. **A common fact is a mechanism of the core.** A participant named in the plan posts a record on the network once:
   a topic and whole numbers. The condition `posted` refers to it: who, about what, within what bounds, how long ago.
   One record settles every deal that refers to it, in the same block. It cannot be corrected or posted twice: what has been
   paid by it cannot be taken back. Whom to believe is chosen by the parties in the plan — the network only passes on the word.
2. **The "travel" sphere, profile `travel/v0`.** Roles: passenger, carrier, arbiter. The stations are not parties: they post
   "left" and "arrived" with lateness in minutes, or "cancelled". A carrier cannot be its own station.
3. **Compensation is in the deal beforehand.** Right after the payment the carrier deposits all the compensation steps from its
   quote. Late — it arrives by itself, in the same second; nobody files a claim.
4. **The next leg depends on the arrival of the previous one**, on any carrier. A missed connection returns the fare of the
   next leg, and the agent books another trip at once.
5. **Boarding is a meeting at the door.** A no-show pays the fare; whoever did not board a trip that left too late does not.
6. **Stations silent** by an agreed moment: whoever boarded has travelled, the rest get their money back.

## What the network sees
That some deal refers to this topic. The topic is a hash, but a timetable is public, so the trip can be guessed; who is
travelling and for how much cannot. The deals have one-time keys as usual.

## Consequences
- The network has a new transaction `fact.post`, a state leaf `posted` and an event to everyone.
- A station's mistake is not corrected on the network. A passenger or a carrier who disagrees opens a dispute within the
  objection period; compensation already paid out is not returned by the plan.
- Deferred: tickets with a name and border documents, luggage, seat choice, moving to another trip of the same carrier, a
  trip catalogue at an indexer, compensation from the first carrier for the difference in price of the new trip.
