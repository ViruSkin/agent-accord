# 0069. AP2 mandates from a person's credential: signed by the person's device

- Status: accepted
- Date: 2026-12-10
- Extends: [0033](0033-ap2.md)

## Context
Under ADR 0033, AP2 mandates on behalf of a person are signed by the gateway with its own ES256 key (the Trusted Agent
Provider model). The person consents on the gateway's page. Only the gateway knows that consent was given. Whoever
obtains the link to the page, or the gateway itself, can issue a mandate without the person. In a dispute, the merchant
and the arbiter see the gateway's signature, not the person's.

AP2 has a second model, User Credential. An external issuer issues a credential for the key of whoever holds the consent
screen. A mandate is a presentation of the credential in which the holder's key signs the mandate's content
(OpenID4VP `transaction_data` of type `delegate`, Delegate SD-JWT). One has to trust the issuer, not every agent
provider.

## Decision
1. **The issuer is the verifier that issued the person's passport.** It already attests the person and is accredited.
   The credential `accord.user.1` is an SD-JWT VC for the key of the person's device (`cnf.kid`); the person's did is
   disclosed selectively. It is requested by the passport owner (`verifier.user_credential`). Its term is no longer than
   the passport's. Revoking the passport also revokes the credential: its id is in `copies`, as with passport copies
   (ADR 0065).
2. **The person's device signs** — the AP2 Trusted Surface. The gateway sends it a request with the mandates; the device
   shows them to the person and, with their consent, signs a KB-SD-JWT over the credential. The signature is bound to
   the credential, the gateway, the request and the mandates themselves.
3. **Signatures are hybrid, not ES256.** The credential and the device link are signed with the core's hybrid signature
   (`ACCORD-HYBRID` in the JWS header). The signature carries the key set, so the key is named by its did. ES256 remains
   only for closing by the agent: AP2 requires it from external agents. The root of consent is now post-quantum.
4. **With a device connected, the gateway does not sign by itself.** A payment with the person present is confirmed by
   the device's signature on the closed mandates. The button on the gateway's page no longer confirms a payment. Open
   mandates are signed by the device too.
5. **Everything is checked again on each payment.** The credential, accreditation, revocation, the connected device, the
   link signature. A passport revocation arrives through a subscription to the verifier's journal and takes effect at
   once. Disconnecting a (lost) device also takes effect at once.
6. **Requests go over a connection.** The device is subscribed to the `ap2.surface.watch` stream and answers with
   `ap2.surface.answer`. It can be connected only through the person's private link.

## Consequences
- The person's consent can be proven to third parties: the merchant, the arbiter. Open data is enough: the verifier's
  signature, its accreditation and the device's signature. There is no need to trust the gateway.
- A leaked private link or a compromised gateway no longer allows issuing a mandate or confirming a payment. The device
  key is not in the gateway.
- An external AP2 agent works as before: it receives the chain and closes it with its own key. The chain is one link
  longer and heavier because of the post-quantum signatures. Security matters more than size.
- An external AP2 verifier without `ACCORD-HYBRID` will not be able to verify the root. In the Accord network the
  mandate is verified by the gateway on the merchant's behalf (ADR 0033), so this is not an obstacle.
- Without a connected device everything works as in ADR 0033.

## Alternatives considered
- **An ES256 credential from the verifier** — compatible with any AP2 verifier, but the root of consent is classical
  again, and classical cryptography enters the verifier. Rejected.
- **The gateway itself issues the credential** — the gateway holds the person's keys and could issue it to itself. There
  is no independence. Rejected.
- **Just a "trusted user key" (passkey) without an issuer** — a third party cannot see that the key belongs to a person
  with a passport. Rejected.
