# Sphere "news" — profile news/v0

ADR 0020. Implementation:
- indexer — `accord-indexer/examples/news/`: schema `schema.json`, rules `news-service.ts`, data `news.json`;
- source — `accord-node/examples/news/newsroom.ts`;
- the person's agent — `accord-agent/examples/news/`;
- gateway — `accord-gateway/examples/news/`;
- scenarios — `accord-e2e/test/news.test.ts`.

There are no deals in this sphere: only records, subscriptions and responses (02 §Response).

## Records (schema news)
- `news.source` — the source's card (`code: "card"`): name, subject, coverage area, languages.
- `news.fact` — a fact (key `code`):
  - `what`, `kind` (kind of event, refined after a dot);
  - `topics`, `tags`;
  - `zone` and `place`, `happened_at`, `lang`;
  - `based_on` — records the fact is based on (someone else's fact means it is a retelling);
  - `evidence` — hashes of images and documents, links;
  - `bond` — a witness bond (bond/v0) at this indexer;
  - `captures` — capture proofs (09 §Capture proof): the device signed an image from `evidence`, the time and the place;
  - `status` (`published` | `withdrawn`), `note`.
- `news.story` — a story (key `code`):
  - `title`, `text` (for a paid one, the introduction);
  - `price` — a paid story: the source sells the full text (a purchase forever, profile media/v0, ADR 0017);
  - `form` (`report` | `analysis` | `opinion`);
  - `facts` — references to facts;
  - `topics`, `tags`, `zone`, `lang`, `status`, `note`.

- `news.translation` — a translation (key `code`): `of` — the record, `lang`, `title?`, `text`. Signed by the translator.

**Correction** — a new record with the same `code` and a `note`: what has changed. **Withdrawal** — `status: withdrawn`
and the reason in `note`. Previous versions remain in the source's journal; the agent shows the history.

## Subscriptions
- To a source — the agent's own node list (03 §Without an indexer): the newsroom's journal directly.
- To a topic — a query subscription at an indexer (03 §Query subscription); the place of the event is `near.on: "record"`.

## Event and independent confirmations (agent)
Facts are merged into one event if `kind` matches, the time is within a window, and the place is:
- within a radius;
- or, if there are no coordinates, the place name matches.

Independent confirmations are the number of different anchors among the facts that do not retell someone else's fact
about the same event. The anchor is:
- for a person — `anchor_news`;
- for an organization — `org:` and the registration number.

## Indexer rules (example)
- A response is only about a record that the indexer has, and with a correct `about_author`.
- A reply is only to a comment about the same record.
- A reaction and a check are about a record, not about a response.
- Comments — no more than `comments_per_hour` per hour per anchor.
- A reaction and a check — one per record per anchor: those from another account of the same person are not accepted.
- Reactions come from the `reactions` vocabulary.
- A person without an organization passport is an eyewitness:
  - they publish facts and translations, but not stories or a source card;
  - a fact has a `zone` and at least one `evidence`;
  - no more than `witness_facts_per_hour` new facts per hour per anchor.
- A capture proof in a fact, whoever it comes from, must verify, and its image must be among `evidence`.
- An optional witness bond (`witness_bond`, profile bond/v0, `what: { witness: true }`): one per term, the fact refers
  to it in `bond`. With a bond — no more than `witness_bond.facts_per_hour` per hour. If the arbiter rules that the
  eyewitness is at fault, the facts under this bond are not shown.

## Capture proof (agent)
The agent checks a capture proof with its own trust view: the manufacturer is accredited by those the person trusts, the
device passport is not revoked. A fact is backed by an image if it was captured near the place of the fact (up to 1 km
by default) and within the window around its time. The event card shows how many facts are backed in this way.

## Paid stories (agent)
The person has a rule: how much per month and the maximum price per story. Within it the agent buys by itself.
- Beyond the rule — only with the person's consent.
- What has been bought is not paid for again: access is a named document, forever.

## Scheduled publication (source)
A one-shot trigger at the set time. Before that time the record is not in the source's journal. The tasks survive a node
restart.

## Responses at the source
The source has a query subscription at the indexer: responses where `about_author` is the source itself. It checks each
one itself and stores it — to show on its own site, to reply. A reply from the source is an ordinary comment with
`parent`; the agent marks it "from the source" (the comment's author is the record's author). The source cannot delete
someone else's response, only not show it on its side.

## Embargo (source and partner)
Node messages:
- `news.embargo` — `{ sealed }`: `{ code, kind, at, body }` sealed for the partner, the envelope is signed by the source;
- `news.embargo.lifted` — `{ record }`: at the set time the source publishes the record and sends the partner the signed
  record itself;
- `news.ack` — the partner's reply.

Before the set time the record is not in the source's journal. The partner prepares a translation or its own story and
publishes it on the news of the release, not by its own timer. An embargo is an arrangement: the source knows exactly
who it was given to; the partner's copy is signed and sealed only for that partner.

## Deferred
- Tracing a leak under embargo.
