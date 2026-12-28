# 0074. Binding AP2 to A2A

- Status: accepted
- Date: 2026-12-13
- Extends: [0033](0033-ap2.md)

## Context
The gateway accepted AP2 payments only through the `ap2_*` skills (the same over MCP and A2A), because no A2A binding
had been published for AP2 v0.2. AP2 v0.2.0 came out on 2026-04-28, but it still has no normative page for the binding.
Meanwhile the reference implementation (`code/samples`) has already settled on a format:
- extension URI: `https://github.com/google-agentic-commerce/ap2/v1`;
- `data` parts: `ap2.mandates.CheckoutMandateSdJwt` and `ap2.mandates.PaymentMandateSdJwt`;
- receipt: `ap2.PaymentReceipt`.

The gateway did not understand an agent written to the reference.

## Decision
- The card of a gateway with AP2 declares this extension with `required: false`, because the skills work without it too.
- A message with mandates in `data` parts is checked in the same way as `ap2_pay`.
- The extension must be requested with the `A2A-Extensions` header, and the URI is compared exactly. Substituting an
  extension's version is a known attack on agent protocols. Without the request we do not accept the payment.
- An AP2 message has no payment number, so the gateway finds the payment by the `nonce` of the closed mandate: the
  gateway issued it for a single payment in `ap2_checkout`. The lookup proves nothing; the signature and the binding to
  the order are checked by `ap2_pay`. The `accord.confirmation` field names the payment explicitly.
- The response comes as artifacts. The order receipt `ap2.CheckoutReceipt` comes at once. This is our key: the reference
  has no order receipt. The payment receipt `ap2.PaymentReceipt` comes on the fulfillment event, without polling.

## Consequences
- An agent written to the AP2 reference pays through the gateway without knowing Accord's skills. It gets the Checkout
  JWT and `nonce` through `ap2_checkout` (over MCP or A2A).
- The format is taken from samples, not from a norm. When AP2 publishes the v0.2 binding, it must be checked against it;
  until then the item is listed among the open questions as conditionally closed.
- Implementation: `accord-gateway/src/a2a.ts`, test `test/a2a-ap2.test.ts`.
