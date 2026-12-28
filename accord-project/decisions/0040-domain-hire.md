# 0040. The "hiring" sphere and a document's copy batch

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0039](0039-domain-gov.md) (document revocation), [0014](0014-holder-documents-pharmacy.md) (holder documents)

## Context
Hiring rests on diplomas and licenses. They are easy to forge and hard to check. There is an opposite trouble too: a
candidate applies to ten places, and employers, by pooling their data, see where else they are applying. Their current
boss may also find out that they are looking for a job. A holder document with selective disclosure solved only the
first half: the signature, `id`, salts and holder's key are the same in every presentation, and presentations are linked
by them.

Zero-knowledge cryptography would make a single document unlinkable, but that is a separate large piece of work.

## Decision
1. **Copy batch** (core, spec 09 §Unlinkability): the issuer issues a document as a batch — each copy has its own
   one-time holder key, its own `id`, salts, decoys and signature; the issue time and the expiry are rounded to a day.
   One copy — one checking party. When they run out, the holder asks for new ones. Revocation covers all copies at once.
   - The holder proof is made out to the checking party and a challenge tied to the request: what was received cannot be
     forwarded.
   - It works without new cryptography, on the same signatures.
2. **The "hiring" sphere, profile `hire/v0`** (`accord-protocol/spec/domains/hire`):
   - issuers are organizations with a right from the registry (`education`, `licensing`); a "diploma mill" without the
     right does not pass;
   - an application comes from a one-time key, with only the required fields and a revocation check;
   - the person reveals themselves only to the one they are going to work for: by the application key's signature over
     their did.

## Consequences
- The cost is size: there are many copies, each with a post-quantum signature. Accepted (security matters more than size).
- Unique fields (a license number) link presentations by themselves — a vacancy MUST NOT require them, nor an agent show
  them, without need.
- Deferred: work references, checks without disclosure ("at least a bachelor's degree"), salary and taxes, disputes.
