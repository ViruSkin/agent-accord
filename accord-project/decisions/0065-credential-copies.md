# 0065. Unlinkable passport presentations: a batch of copies

- Status: accepted
- Date: 2026-12-08
- Extends: [0040](0040-domain-hire.md) (document copy batch), [0006](0006-verifiers-and-accreditation.md)

## Context
A person shows their passport to many: "over 18" to a pharmacy, to a rental shop, to a classifieds board. Presentations
of one passport can be linked by its `id`, signature, salts and the owner's did, so verifying parties that pool their
data see the person's trail. The open question proposed a zero-knowledge signature (BBS+). There are no mature
post-quantum schemes of this kind, and security matters more than size.

## Decision
1. **A batch of passport copies**, the same technique as for documents (ADR 0040). The owner asks their verifier for
   copies on one-time keys (`verifier.copies`). Each copy is an ordinary passport: its own `subject`, `id`, salts,
   decoys and signature. Those checking it need nothing new.
2. **The owner brings the claims.** The verifier does not keep the values after issuing, so the owner attaches the
   original passport and the disclosures, and the verifier checks each one against its hash. The owner may carry over
   only some of the claims into the copies.
3. **Time by whole days.** `issued_at` is the start of the day, but not earlier than the verifier's common boundary (its
   first issued passport), so that the check of accreditation at the time of issue passes. `expires_at` is the start of
   the day on which the original passport expires. The exact moment of issue does not link the copies.
4. **Revoking** the passport names all its copies in the same record (`copies`).
5. The agent keeps the copies. It shows each checking party its own copy, and the same party the same copy.

## Consequences
- Presentations to different checking parties cannot be linked cryptographically. Only a disclosed unique claim can link
  them, so the agent discloses the minimum.
- After a revocation, holders of the copies can learn that the copies belonged to one person. Accepted: this does not
  reveal past presentations to those who hold no copies, and revocation is a rare event.
- Many copies are needed, each with a post-quantum signature. The cost in size is accepted.
- The number of copies is not limited, except for 20 per request. A verifier MAY set its own limit.

## Alternatives considered
- **BBS+ and similar signatures** — one signature, unlinkable presentations, but on elliptic curve pairings, that is,
  with no post-quantum security. Rejected until a post-quantum replacement appears.
- **A proof of "the passport is in the network's list" using the `person` circuit** — unlinkable, but the claims would
  have to be proven in the circuit, and the security is the same as UltraHonk's. Rejected as the main method. The
  circuit stays for a person's vote (ADR 0057).
- **A new did and a new passport for every checking party** — the person is verified from scratch each time. Rejected: a
  copy does the same without a repeated check.
