# 0014. Holder documents; pharmacies and clinics

- Status: accepted as a direction
- Date: 2026-11-25
- Extends: [0005](0005-indexer-schemas.md), [0006](0006-verifiers-and-accreditation.md), [0012](0012-domain-taxi.md)

## Context
Pharmacies and clinics test the core on things that commerce, taxi and rental did not have:
- a prescription is written by a doctor and certified by the clinic — the document has several signatures;
- a prescription cannot be filled twice, nor a repeat one ahead of time;
- the pharmacy needs the medicine, not the diagnosis;
- the patient accumulates a health card and shows only the needed parts of it.

The format of a health card and a prescription differs between clinics and countries. Hard-wiring it into the core would
make the core "medical".

## Decision
1. **The core has a general "holder document" mechanism** (`accord-core/src/document.ts`, spec 09 §Holder documents).
   The core does not know that this is a prescription or a health card entry:
   - the **kind** (`type`) and the **schema** (`schema`, meta-schema v0 from ADR 0005) are set by the issuer of the
     document;
   - the **fields** are salted hashes, like passport claims; the holder shows them selectively;
   - **signatures are in order**: each next signer signs the document together with the previous signatures ("on top").
     Who has to sign is decided by the checking party (sphere rules), not the core;
   - the **holder** is the agent's did; only the holder can present it (an envelope from the holder);
   - the holder attaches to the document the **signers' passports** with disclosed claims — the issuer provides them.
2. **Use is recorded in the network** (transaction `document.use`):
   - the document has `uses: { count, interval_ms }` — how many times, and no more often than once per how long;
   - the mark of the n-th use is `H(document digest, n)`; neither the document nor the holder can be learned from it;
   - the network rejects a repeated mark, a use out of order and a use before the interval has passed (by the network's
     clock);
   - the use is recorded by whoever gives the goods or the service — at the moment of handing over, not when ordering.
3. **The health card is the clinic's format.** Example: `accord-node/examples/clinic/card-schema.json` (`health.rx`,
   `health.allergy`, `health.visit`). The clinic signs the document on top of the doctor; the doctor signs with their
   own key, with a passport from the license registry. The patient collects the documents themselves: the response is
   sealed for them. The clinic's archive required by law is outside the protocol.
4. **A pharmacy is a commerce shop**; there is no separate profile. General additions were made to the `commerce/v1`
   profile:
   - a listing MAY require a document (`requires_document: { type, fields, quantity_field }`);
   - the buyer puts a presentation of the document into the quote request — only the needed fields;
   - the shop checks the document, its own rule about the signers, and that a use is still available;
   - it records the use at handover (`collected` or `handed_over`); if that fails, it does not give the goods, and the
     deal refunds the money at the deadline.

   The pharmacy's rule (example `accord-node/examples/pharmacy/policy.ts`): a doctor entitled to prescribe signed first,
   a licensed clinic signed on top, and both passports come from registries the pharmacy trusts for medical claims.
   The pharmacy sees the revocation of a doctor's license at once through its subscription.
5. **Pickup** in commerce is a general way of receiving goods (spec, commerce domain): a pharmacy MAY hand out
   prescription goods only this way.
6. **The clinic as a sphere of services** (appointments, payment by a third party — the insurer, referrals) is the next
   step.

## Consequences
- The same mechanism suits any holder documents: a coupon, a voucher, a ticket, a warranty card. They need no new
  core mechanisms.
- The network stores the marks of use but does not know what was used.
- Revocation of the document itself by its issuer (a doctor cancelled a prescription) was not done here; it came with [0039](0039-domain-gov.md).

## Deferred
- Revocation of a document by its issuer.
- The document's signature in time: whether a prescription is valid if the doctor's license was revoked after it was
  written (currently it is not).
- Transferring a health card between clinics and the format of an "extract".
