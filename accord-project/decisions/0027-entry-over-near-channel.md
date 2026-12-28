# 0027. Entry by document over the near channel

- Status: accepted
- Date: 2026-11-28
- Extends: [0016](0016-transferable-documents-tickets.md), [0026](0026-meeting-over-near-channel.md)

## Context
At an entrance with a ticket (or any holder document) the person showed the holder proof as a picture (QR): a fresh
signature of the current holder, valid for 5 minutes. This is the same weakness as with the former meeting code: the
picture can be photographed and forwarded, and within 5 minutes whoever received it can enter with it. Meeting proof has
already moved to the near channel (ADR 0026); entry is next.

The difference from a meeting: the turnstile and the phone have no common deal. The turnstile does not know which ticket
will come, and the phone does not know the turnstile's deal id.

## Decision
1. **The issuer's challenge.** The turnstile sends a fresh `challenge`, its `venue` key and a signature. The phone
   offers the person only documents signed by that key: someone else's turnstile cannot collect proofs.
2. **A hint about the document.** The person chooses a ticket; the phone sends `hint` = H(document mark, challenge). The
   turnstile finds the ticket among those issued. Only those who have seen the document know the mark, and the hint is
   new for each challenge: an outsider cannot link two entries.
3. **A round trip in both directions.** The channel key comes from the mark and the challenge. First the turnstile
   measures the round trip, then the phone; both refuse if it takes more than 30 ms (relaying through a network).
4. **A holder proof for the challenge.** The phone signs a holder proof with `for` = the turnstile and this `challenge`,
   using the key that holds the document now. It cannot be made in advance, and it is no good for another turnstile or
   another challenge.
5. **No AI.** Through the gateway, consent to entry is on the person's page; the AI sees only the request.
6. The holder proof as a string (`accordhold:`) remains for presentation over the network with `for` (subscriptions, ADR
   0017).

## Consequences
- Cinema entry is over the near channel only; there are no more codes on the person's page.
- The cinema's command line does not check entry: a terminal has no radio.

## Deferred
- Checking a face or passport at the entrance for a named ticket.
- Entry when the turnstile has no connectivity (checking the holder against the network later).

## Rejected
- A code that changes every few seconds: it can still be forwarded in real time.
- A hint by the holder's did: it links one person's entries.
