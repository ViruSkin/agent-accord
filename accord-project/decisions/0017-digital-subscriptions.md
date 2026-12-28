# 0017. Digital subscriptions and purchases: online cinema, music, channels

- Status: accepted as a direction
- Date: 2026-11-25
- Extends: [0014](0014-holder-documents-pharmacy.md), [0016](0016-transferable-documents-tickets.md)

## Context
Subscriptions test the core on repeated payments, digital access and private records for many readers.
Today's problems:
- people "forget" to cancel a subscription and pay for years;
- ten people use one account;
- a channel's author depends on the platform that holds the money and the subscribers.

How much a service pays rights holders and how it splits money between performers is the service's own business (the
third layer), not the protocol's.

## Decision
1. **Core (layer 1):**
   - **Group key.** The core can encrypt one text for many: `encryptWithKey` and `decryptWithKey` (AES-256-GCM, the key
     id is the hash of the key). A channel's posts lie encrypted in the author's open journal; each subscriber receives
     the period key sealed for their one-time key.
   - **Holder proof "for whom".** A holder proof (ADR 0016) can state for whom it was made out (`for`). A service that
     receives the proof over the network compares `for` with the sender, so forwarding someone else's proof does not
     work. For showing it at an entrance (QR) `for` is not needed.
2. **Profile `media/v0` (layer 2; examples: online cinema, music, a channel on one framework).**
   - **Access is a named holder document** for a one-time key: a subscription for a period, a rental for hours or a
     purchase forever. The service gives out a video, a track or a channel's period key only on a fresh holder proof
     made out to the one requesting.
   - **Payment at the start of the period:** the payout to the service is on the "access granted" fact; if it is not
     granted by the deadline, the money goes back.
   - **Renewal without polling.** The person consents once: "renew until cancelled, at no more than X". At the end of
     the period a one-shot trigger fires at the agent (a deadline from the contract), and the agent buys the next period
     back to back with the last. If the price is above the consent or the service refused, the agent does not renew but
     asks the person. To cancel simply means there is no next period.
   - **Two purchase mechanisms, chosen by the service:** a subscription to the catalog or the purchase of a single item
     (a track forever, a film for rent).
   - **Channel:** the key for posts changes every key period. The archive is open to a subscriber until the end of their
     subscription; posts published after the subscription ends cannot be read, while what has been read stays with them.

## Deferred
- A trial period, a family subscription (one pays, several have access), donations to the author.
- Payouts to rights holders through the network (a "listener-based" split).
- Protection of the content itself (DRM): in the example the service gives out content only on a proof; what the person
  does with it next is outside the protocol.
