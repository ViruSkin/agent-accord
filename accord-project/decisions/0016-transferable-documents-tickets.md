# 0016. Transferable documents; the "tickets" sphere (example: a cinema)

- Status: accepted as a direction
- Date: 2026-11-25
- Extends: [0014](0014-holder-documents-pharmacy.md)

## Context
A ticket is a holder document that can be given to someone else. For example, buying cinema tickets for a group and
handing them out. Three things are needed here:
- one ticket cannot be sold to two people;
- it cannot be used to enter twice;
- the organizer wants to fight ticket touts.

There are also named tickets (festivals) that are not transferable at all. The rules are set by the organizer, not the
protocol.

## Decision
1. **Core (layer 1): the transferable document.**
   - The document has a `transfers` field — how many times it can be transferred; 0 means named.
   - A transferable document is issued to the holder's **one-time key**: the key is not linked to an identity in any way.
   - The issuer registers the document in the network at once: transaction `document.register`, the mark
     `H(digest, holding)`, the holder, the transfer cap.
   - A transfer is the transaction `document.transfer`. It is signed by the current holder, and the network reassigns the
     holder to a new one-time key. The network rejects a transfer:
     - not from the current holder;
     - beyond the cap;
     - made a second time — so one ticket cannot be sold to two people.
   - The recipient accepts the package (the document and the fields) only if their key holds the document in the network.
   - The **holder proof** is a fresh (no older than 5 minutes) signature of the current holder over the document's mark:
     `accordhold:…`. At the entrance the checker compares it with the holder in the network and records the use of the
     document (`document.use`, ADR 0014). It cannot be used to enter a second time.
2. **The "tickets" sphere, profile `tickets/v0` (layer 2, example: a cinema).** The organizer's rules for each show:
   - **Ticket kind:** transferable (with a transfer cap, for example one: you bought it and gave it to a friend, the
     friend cannot pass it on) or named.
   - **Per person:** no more than N tickets per person. Counted by the **passport anchor** (ADR 0012), so a second account
     of the same person does not help.
   - **When the money goes to the organizer:**
     - `on_issue` — when the tickets are issued;
     - `after_start` — at the start of the show; until then a cancelled show refunds everything, and a return to the box
       office refunds everything except the retained part.
   - **Return to the box office:** before a deadline and with a retained part, by the organizer's rules. The organizer
     confirms the return: it checks that the tickets were not transferred or used to enter, and cancels them (records
     their use in the network).

   Search: the `events` schema (venues and shows); free seats are in the quote.
3. **Touting.** The protocol cannot control the price of a resale for cash, and we say so plainly. What works against
   bulk buying is the per-person limit by anchor, named tickets and the transfer cap.
4. **Resale** happens not with the organizer but on a future classifieds board, on top of the transfer.

## Deferred
- Resale through a classifieds board (transfer and payment in one deal).
- ~~Holder proof over NFC~~ → entry over the near channel (ADR 0027).
- A hall plan with seat categories; season passes (a document with N entries — `uses` already exists).
- Concerts and festivals with a face or passport check at the entrance for named tickets.
