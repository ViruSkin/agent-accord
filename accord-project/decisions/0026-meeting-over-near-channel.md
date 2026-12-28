# 0026. Meeting proof over the near channel

- Status: accepted
- Date: 2026-11-28
- Extends: [0012](0012-domain-taxi.md)

## Context
A meeting proof is a party's signature with the key of its role in the deal. By it the network believes that the
passenger got into the car and the parcel was handed over in person. Until now it was passed as a string or a picture
(QR), signed in advance and valid for several minutes. The picture has three weaknesses:
- it can be photographed or forwarded;
- it can be coaxed out of someone: "send me the code, I'll leave it at the door";
- it says nothing about where the other party was. In the target architecture there are no pictures. The parties'
devices talk to each other nearby — over Bluetooth LE or NFC.

## Decision
1. **Challenge–response.** The party whose fact will carry the proof (the courier, the car) sends a challenge: a fresh
   random `challenge`, a hint about the deal and its signature with the role key. The signature and roles are encrypted
   with a key from (deal, challenge). An outsider on the air sees random bytes and cannot link two challenges of one
   deal.
2. **The person sees who is nearby.** Their device finds the deal by the hint and checks that the challenge comes from a
   party to that deal. Only then does it ask the person: "the courier for your order is nearby". A fake courier without
   the role key will not even get as far as the question.
3. **The token is for this challenge and only for this party.** The token has `challenge` and `peer` — the role key of
   the challenger. The network accepts a token with `peer` only in a fact from that role. Such a token cannot be signed
   in advance: the challenge does not exist yet.
4. **A ping–pong round trip.** Both parties measure the round trip over the channel with a response only the owner of
   the channel key knows. A long round trip means relaying through a network, and the meeting is not confirmed. A
   software measurement is an estimate; a device with a ranging module (UWB) SHOULD be used to measure at the radio
   level.
5. **`near` in the plan.** The `cosigned` condition with `near: true` accepts only a token from the near channel. A
   string or picture with a valid signature does not release such a payout.
6. **No AI.** The person gives consent on their device or on the gateway's private page. The AI sees only that a meeting
   has been requested.
7. **The transport belongs to the device.** The protocol defines the frames (JSON), while BLE GATT, NFC ISO-DEP and so
   on are implemented by the participant's device. The core has `ProximityLink`, `requestMeeting`, `answerMeeting` and a
   pair of in-memory ends for tests.

## Consequences
- All spheres with a meeting require `near`: courier delivery, handover at the counter, boarding a taxi, "arrived" at
  reception, handover and return in rental, handover on the classifieds board. The gateway's private page no longer has
  codes to show; the `accordmeet:` string remains only in the core (`meetingToQr`) as a debugging format.
- A meeting for an act (rental): the challenge carries the act's hash, and the device confirms only an act the person
  has already viewed and signed. A swapped act gets no confirmation.
- A person can also be the challenger (a seller on the board): `Agent.meet` is the same as an organization's `Node.meet`.
- Participants' command lines do not hold meetings: a terminal has no radio. A fact with a meeting is written by the
  device nearby.
- Existing deals accept tokens without `challenge` as before; new plans SHOULD be written with `near`.
- A passive tag (RFID, an NFC sticker) does not confirm a meeting by itself: it does not answer a challenge. It can
  only help devices find each other.

## Deferred
- Measuring the round trip at the radio level (UWB) and device certification.
- ~~A meeting with no connectivity on either side~~ → ADR 0090: a near-channel token without a lifetime.

## Rejected
- QR and other pictures — they can be forwarded and coaxed out.
- A passive tag as proof — it gets copied.
- A shared deal secret for the BLE tag — an extra exchange when concluding the deal; the hint by challenge is enough.
