# Sphere "digital subscriptions and purchases" — profile media/v0

ADR 0017. Implementation: `accord-node/examples/media/` (one service framework; data: `video.json`, `music.json`,
`channel.json`), `accord-agent/examples/media/`, scenarios — `accord-e2e/test/media.test.ts`.

## Roles
`buyer`, `provider`.

## Catalog
Schema `media`:
- `media.service` — name, kind (`video`, `music`, `channel`), subscriptions;
- `media.item` — a film or a track: whether it is included in a subscription, price, rental hours (`null` — forever).

## Quote
The request is `{ plan | item, holder, after? }`:
- `holder` — a one-time key of the access holder;
- `after` — renewal: the new period starts back to back with the end of the previous one if the delay is less than a
  period.

The response contains what is being bought, the price (sealed), `access: { from, until }`, the deal key and the payout
address.

## Access
A holder document of kind `media.access`, not transferable. Fields:
- `service`;
- `kind`: `subscription`, `rental` or `purchase`;
- `plan` or `item`;
- `title`, `from`, `until`.

## Purchase under a power of attorney
It is possible to buy for someone else — a child, a parent (spec 04 §Deal by power of attorney, ADR 0096): the offer
contains `principals.buyer` with a power of attorney for `media` in the role `buyer`, and the access holder key
(`holder` in the quote request) is given by the principal. The representative pays; the service gives the access
document both to the buyer and to the principal (`accord.document.fetch`), but only the owner of the key can use it. A
service without rules for checking powers of attorney does not accept such purchases. The representative may also pay
from the principal's funds (spec 12 §Spending by power of attorney, ADR 0097): the deal is opened by a spend, not by a
lock.

## Payment plan
One payout to the service on the fact `issued`. A full refund happens if there is no `issued` by the deadline.

## Messages
- `media.play { item, proof }`:
  - `proof` — a holder proof with `for` = the sender;
  - the service MUST check the holder, the freshness, `for`, and that the access is valid now and covers the item.
- `media.key { epoch, proof }` — the key of a channel period:
  - it is issued if the subscription is valid up to the start of the key's period or later;
  - it is sealed for the access holder's key.
- Channel posts are records `media.post { epoch, at, body }` in the author's journal; `body` is encrypted with the
  period key.

## Renewal
Done by the agent, not the service: a one-shot trigger at the end of the period, within the person's consent on price.
