# 0067. Blind anchor: OPRF instead of HMAC at the accreditor

- Status: accepted
- Date: 2026-12-08
- Extends: [0012](0012-domain-taxi.md) (reputation anchor), [0054](0054-admission-rules.md)

## Context
An anchor is a person's pseudonym derived from a document issued once in a lifetime. It is used to count reputation and
"per person" limits. The accreditor computed it as an HMAC of "country|number" with its sphere key. The verifier sent
the number in the clear, and the accreditor, the central point of the whole sphere, accumulated document numbers and
knew who had appeared in which sphere. The open question proposed OPRF and deferred it, because there are no mature
post-quantum OPRFs.

## Decision
1. **The anchor is the output of an OPRF** under RFC 9497, suite `ristretto255-SHA512`, OPRF mode. The sphere key is
   derived from the accreditor's private seed and the name of the sphere.
2. **The verifier blinds the input.** `{ sphere, blinded }` goes to the accreditor, `{ evaluated }` comes back. The
   accreditor does not accept a number in the clear.
3. Only a currently accredited verifier may ask, as before.
4. **The public key is not published**, and the verifiable mode (VOPRF) is not used (see Consequences).
5. The implementation is `@noble/curves`, already among the core's dependencies; there are no new packages.

## Consequences
- The accreditor learns neither the number nor the country, and two requests for the same document cannot be linked.
  Blinding hides the input unconditionally: a quantum adversary will not reveal the numbers, neither now nor
  retroactively from saved requests. The main leak is closed post-quantum.
- The secrecy of the sphere key rests on the discrete logarithm. A quantum adversary with an "input — response" pair can
  compute the key and then find out whose anchor is whose by trying all numbers. Only an accredited verifier has such a
  pair, and it sees its applicants' numbers anyway. That is why the public key is not published: otherwise everyone
  would have the pair. A replacement with a post-quantum OPRF is a new open question, "Post-quantum anchor key".
- It is impossible to check that the accreditor did not substitute the key for a particular verifier. This is the same
  degree of trust as before: the accreditor computed the anchor anyway.
- Anchor values change with the transition. The stage is a concept, no reissue is needed.

## Alternatives considered
- **Keep HMAC** — the accreditor goes on accumulating numbers. Rejected.
- **A verifiable OPRF (VOPRF) with a public key** protects against key substitution, but a quantum adversary would get
  the key from the public key and enumerate everyone's anchors. Rejected: security matters more.
- **Lattice-based post-quantum OPRFs** are published but neither mature nor standardised. Deferred until there is a
  standard.
- **The verifier computes the anchor itself with a common sphere key** — any verifier could enumerate other people's
  anchors. Rejected.
