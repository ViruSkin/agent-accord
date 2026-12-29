# 0160. A court annuls a document

- Status: accepted
- Date: 2026-12-29
- Extends: [0039](0039-domain-gov.md), [0023](0023-audit-by-warrant.md)

## Context
Only a signer could revoke a document. If a court has annulled a permit and the agency does not revoke it, or no longer exists, the document stayed valid for everybody.

## Decision
1. **A document may name its jurisdiction.** The field is signed, so the signers themselves put the document under the courts of that country.
2. **The network's list of auditors says which of them are courts** (`court: true`).
3. **A revocation counts if it is made by a signer or by a court of the document's jurisdiction.** The network does not know the document and accepts the operation as before; whoever relies on the document checks who made it.
4. **The court records it in its journal**: the mark of the document and the number of the case, without the document.

## Consequences
- Everybody learns at the same moment, as with a usual revocation, and documents issued on its basis fall too.
- A document without a jurisdiction is beyond any court of the network: that is visible in it, and whoever checks may refuse to rely on it.
- A court annuls only by a document it has been shown. It is as final as any revocation: to restore means to issue anew.

## Rejected
- Every court may annul every document: one country would rule over the documents of another.
- Shares of several authorities, as for disclosure: annulling opens nobody's data, and the act is public at once.
