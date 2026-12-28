# 0096. Power of attorney

- Status: accepted
- Date: 2026-12-17
- Refines: [ADR 0030](0030-open-questions-review.md) (delegation)

## Context

Only the owner of the key can run a deal. An organization assigns individual deals to employees with a role key (ADR
0063), but a person cannot act for another person. Yet this is ordinary life: a parent for a child, a guardian for an
elderly person, an adult son for his mother at her request, a representative under a notarised power of attorney.

## Decision

1. **A power of attorney is a holder document** (spec 09 §Holder documents) of the kind `accord.power`, known to the
   core. The holder is the representative. Fields: `principal`, `basis`, the limits `profiles` and `roles` (sphere
   profile names without the version, and roles; `*` means any); the term is the document's term.
2. **Basis.** `consent` — signed by the principal themselves, with their own passport. `law` — appointed by an authority
   (guardianship, a court, a birth registry): the verifying party decides which authorities it trusts to appoint
   representatives, by their passports.
3. **In a deal.** The representative is a party to the deal with their own keys and money: the right to sign is not
   transferred to another did (ADR 0030 remains in force). The offer names for whom they take their role:
   `principals: { role: { principal, power } }` — signed together with the offer, so the agreement says forever for whom
   it was concluded. The power of attorney applies only to the roles of the offer's author.
4. **Check.** Every party that received such an offer MUST check the power of attorney before accepting: the signatures
   and the signers' passports against its own trust view, the basis, the limits, the term and revocation, with a single
   request to the network at that moment. Without checking rules an offer under a power of attorney is not accepted.
5. **Revocation** is the network transaction `document.revoke` by the signer (ADR 0039): the next check by any party sees
   it at once. Deals concluded before the revocation remain in force, like a contract signed under a then-valid power of
   attorney.
6. **The result of the deal** belongs to the principal: the sphere profile makes out the document issued by the provider
   to the principal's key, and the principal collects it themselves.

## Consequences

- The core does not know who is related to whom: what counts as a basis in law is decided by the verifying party
  (sphere, jurisdiction).
- A power of attorney on the side that responds to an offer is in its acceptance (ADR 0098).
- The money is the representative's, or an allowance: an amount of the principal's in the network that the
  representative spends only into deals (ADR 0097).
- Representation of the party that responds to an offer (not the author) is deferred: in v0 the power of attorney is
  named by the author.
