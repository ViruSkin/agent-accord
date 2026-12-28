# 0039. The "government services" sphere and document revocation

- Status: accepted as a direction
- Date: 2026-12-04
- Extends: [0014](0014-holder-documents-pharmacy.md) (holder documents)

## Context
The project's goal is adoption by the state. Certificates, extracts and permits are what the state issues every day, and
all of it already fits holder documents. But something was missing: a document could not be **revoked**. A permit is
revoked for a violation, a certificate is replaced, a license is suspended. Without revocation a checking party accepts
a document that no longer exists, and a permit issued on the basis of a cancelled act lives on.

The usual troubles of government services:
- a person carries papers from one agency to another;
- the statutory term is broken, yet there is no trace;
- a revoked permit continues to be presented.

## Decision
1. **Document revocation is in the core** (spec 09, 12):
   - the status tag is `H({ document: H(<fields without sigs>), status: true })`; without the document it cannot be
     linked to it;
   - the network transaction `document.revoke { tag }`; the network stores who revoked and sends the event to all
     subscribers;
   - a document is revoked if the revocation comes from one of its signers; someone else's revocation under the same tag
     does not count, so the network does not have to know the document;
   - the check at the moment of presentation is a single request to the network; whoever relies on the document for
     longer learns by an event.
2. **The "government services" sphere, profile `gov/v0`** (`accord-protocol/spec/domains/gov`):
   - an agency is an organization with the claim `agency` in its passport from the state registry;
   - the fee is in escrow, issuance is due within the statutory term; if nothing was issued, the fee goes back by
     itself, and the delay stays in the network;
   - the applicant shows other agencies' documents themselves, only the required fields; the agency also checks for
     revocation;
   - what was issued on the basis of a revoked document is revoked in turn — on the event, without rechecks.

## Consequences
- Other spheres need revocation too: a prescription, a policy, a ticket, access to a subscription.
- Deferred: appeal (a court as the arbiter), revocation by a body that did not sign the document (a warrant, spec 11),
  free services, an employee's signature on top of the agency's.
