# 03. Indexers and search

## Purpose
How public records become findable without turning the indexer into an intermediary.

## Indexer schemas (ADR 0005)
- An indexer MUST publish the data schemas it accepts as signed
  `accord.schema` records with a version.
- **The schema identifier is the hash of its body**: `sha256:` + hex(SHA-256(JCS(body))). The same
  schema at different indexers has one id. A participant publishes data under it
  once and registers with all such indexers.
- A schema MUST be described in the protocol's **meta-schema**. It specifies:
  - fields, types, units;
  - required fields;
  - fields for search and filtering;
  - **variant axes**;
  - the indexer's terms.
- A participant registering data MUST refer to the schema hash in its records.
- An indexer MAY take another indexer's schema unchanged: the id will match.
- An agent's request MUST specify the schema it is built on.

### Meta-schema v0
A schema is the body of an `accord.schema` record in the indexer's journal:
`{ v: 0, name, version, record_types: { <record type>: { fields, key?, variants? } }, terms?, description? }`.

Field types:

| Type | Value |
|---|---|
| `string`, `text` | string; `text` is for text search |
| `integer`, `boolean` | safe integer; boolean |
| `enum` | one of the strings in `values` |
| `datetime` | RFC 3339 UTC |
| `did`, `ref`, `url` | identity; record id; http(s) address |
| `money` | `{ amount, currency }`: amount is an integer in minimal units, currency is three capital letters |
| `geo` | `{ lat_e6, lon_e6 }`: degrees × 10⁶, integers |
| `object` | nested `fields` |
| `array` | elements described by `items` |
| `map` | free-form attributes `{ name: string | integer | boolean | [string, …] }` (a list is for `set` and `none`) |

Field properties: `required`, `filter` (`true`, or `"range"` for integer, money, datetime),
`search`, `min` and `max` (the value for numbers, the length for strings and arrays),
`unit`, `description`.

- Fields not described in the schema are NOT ALLOWED. `map` serves for free-form attributes.
- `key` is a required field of type `string`, `ref` or `did` by which new records **replace** old ones.
  The author's record with the highest `seq` among those of the same type and key is in force.
- `variants: { field, attributes, axes }` — where the variants are (an array of objects), which
  `map` field holds their attributes, and which keys of those attributes serve as variant axes.
- Record types of a schema MUST NOT start with `accord.`: that is the core's namespace.

A sample schema is `accord-indexer/examples/goods-indexer/schema.json`. It is an example, not a
standard.

### Variants and result level
If a schema declares variant axes, a request MAY leave some of the axes unset. The indexer then
groups results by product rather than by variant. Example: "loft-style table lamps" without
a size — the agent sees models and patterns, and the size is chosen later.

## Registration and synchronization (v0)
1. The participant obtains the schemas: `indexer.schemas` → `indexer.schema_list` `{ schemas: [records] }`.
2. The participant publishes records in **its own** journal with `schema` = the id of the indexer's schema.
3. Registration: `indexer.register`, body `{ url, credential?, disclosures? }`. `url` is
   the node's address for `accord.log.get`; the indexer MUST refuse addresses of private networks, both here and before
   each connection (it may listen to them only when set up for that). The passport and claims are as the indexer requires.
4. The indexer checks the passport (section 09), fetches the node's journal itself, verifies the chain
   from the head it knows and takes the public records under its schemas. It skips records without a schema
   and private records.
5. The response is `indexer.receipt` with a **receipt**.
6. From then on the indexer is **subscribed to the participant's journal** (section 10). New records arrive
   immediately, and a receipt is issued for each batch. The participant gets receipts through the
   `indexer.watch` subscription. If the history provably contradicts the known one, the subscription is closed, the participant
   is excluded from search, and a repeated registration gives the error `chain_mismatch`. A failure of the connection or a
   malformed answer is not such a proof: the indexer tries again.
7. On restart a participant — a node or a person's gateway — SHOULD introduce itself again (`indexer.register`) to the indexers that hold
   its records, with the claims it disclosed to them before. They take the new `url` and resubscribe from the head they hold. An indexer that is out
   of reach is tried again after a growing pause; the refusals `forbidden` and `chain_mismatch` end the attempts (ADR 0143).
8. **The author is offline.** If the subscription to a participant's journal broke off and the participant has mirrors
   (`accord.storage`, section 13), the indexer SHOULD immediately, on the disconnect event, subscribe to the journal
   through a mirror and continue from its own head: the storefront stays in search, and anything new that the mirror
   receives from the author arrives without the author. The verification is the same (author's signatures, chain). If a
   mirror served something wrong, the mirror is at fault, not the author: the indexer moves on to the next source and
   does not exclude the participant. When the author returns, it introduces itself again (item 7), and the indexer
   resubscribes to the author itself. There are no retries on a timer.

### Address (ADR 0153)
Whoever has a deal with a participant and does not find it at the address they know MAY ask an indexer: `indexer.where { did }` → `indexer.where { url }`. `url` is the address from the
registration; the indexer MUST answer `null` if it serves no public records of this participant. The access rules are those of search. The one who asks MUST use the address only if the participant
itself answers at it with its signed card (section 10), and SHOULD ask the arbiters of the deal first (section 06).

### Receipt (v0)
A separate signed document:
`{ v: 0, indexer, author, seq, head, accepted: [id…], rejected: [{ id, errors }…], accepted_at, sig }`.
Signature: `"accord/receipt/v0\n"` ‖ JCS(receipt without `sig`).

The participant SHOULD check that `head` matches the id of its own record `seq`:
this is how it makes sure that the indexer sees the same history.

### Indexer rules (v0.1)
On top of the schema an indexer MAY apply its own rules for acceptance and display (ADR 0018):
- refuse a record that passed the schema — the reasons MUST be in the receipt (`rejected[].errors`);
- not show an accepted record until a condition is met (for example, while a deposit is in force).

The rules are the indexer's business: the protocol only requires that the refusal be visible to the author. The author
SHOULD wait for the receipt for that very record (the `indexer.watch` stream): the record may reach the indexer by
subscription before the repeated registration.

### Passport revocations
An indexer SHOULD be subscribed to the journals of trusted accreditors and verifiers
(section 10). When a participant's passport or its verifier's accreditation is revoked, the participant
is immediately excluded from search and synchronization until it registers again.
- A trust journal that has never been reached is the same as one whose subscription broke.
- A broken subscription to a trust journal is an event, not silence: until it is restored, an indexer that requires a
  passport MUST answer searches with `unavailable` and close query subscriptions (`indexer.query.closed`).
  It restores the subscription from the known head and verifies continuity by `seq`; it re-checks the passports.

### How an indexer finds verifiers
A verifier's address is taken from the accreditation record (field `url`). The addresses of trusted
accreditors are in the indexer's settings.

## Search (v0)

### Request
Message `indexer.search`, body:

```
{ v: 0, schema: <schema id>, type: <record type>,
  filters?: [ { path, op: "eq", value } | { path, op: "in", values } | { path, op: "range", min?, max?, currency? } ],
  text?: "words", near?: { lat_e6, lon_e6, radius_m, on?: "author" | "record" }, group?: "object" | "variant", sort?, after?, limit? }
```

- `path` is a dot-separated path through the schema's fields. Arrays are traversed; after a
  `map` field comes the attribute name (for example, `variants.attributes.size`). Only
  fields with `filter` can be filtered on. `range` is for fields with `filter: "range"` and for
  `map` attributes. For money, `range` requires `currency`.
- All filters must hold at once. Filters on variants must hold **on
  one and the same variant**.
- `text` — all the words must occur in fields with `search: true` (case-insensitive).
- `near` — within the radius there must be a `geo` point (`filter: true`) of the record itself or of the author's
  context records (records of other types of the same schema, see `records` below): the agent recomputes `distance_m`
  from the same ones. This is a search area, not an exact address. `on: "record"` — within the radius there must be the
  place **of the found record itself** (an event, a fact), not just any location of the author (ADR 0020).
- `group: "variant"` — one result row for each matching variant.
- `sort` (v0.2) — the result order, see §Result order.
- `limit` — 50 by default, maximum 200.
- `after` — a cursor `{ key, id, variants }`: the sort key, `id` and `variants` of the last row of the previous page;
  `key` has as many values as the request has sort keys. A page MUST contain the first `limit` matches strictly after
  the cursor, or from the start of the results if there is no cursor. There is no other way to page (the protocol has no
  row number `offset`): the cursor is part of the request and therefore of the signed `query_hash`, so a row at the page
  boundary cannot be dropped unnoticed (§Result order, omission proof). In a query subscription `after` MUST NOT be
  present — `bad_request`.

### Query subscription (v0.1, ADR 0020)
The stream `indexer.query.watch` (10 §Channels); the opening body is a search request. The indexer validates the request
and answers `indexer.query.watching` `{ query_hash, until? }`, then for each newly accepted record matching the request
(subject to the display rules, the author's passport and the area) — `indexer.query.match`
`{ query_hash, n, record, context, author: { claims, url } }`, where `n` is the sequence number of the event: the
subscriber can see a gap.
- Opening a subscription counts as one search under the rules of §Search subscription (without a pass or quota —
  `payment_required`). The subscription lives until the pass's `until` and closes exactly at that moment.
- The stream ends with the event `indexer.query.closed { query_hash, reason, sent }` (`sent` — how many matches
  were sent). The indexer MUST NOT close the stream silently.
- The agent MUST verify the record itself: the signature, that it matches the request and is in the area. Context
  records are only those of the same author and schema.
- The stream does not send past matches — an ordinary search gives those. The agent SHOULD open the stream first and
  search afterwards.
- The indexer MUST NOT require periodic re-asking: the event goes out at the moment the record is accepted.

### Response
`indexer.results`, body `{ response, records }`:
- `response` — a document signed by the indexer: `{ v, indexer, query_hash, at, total, items: [{ id, author, variants,
  distance_m, key }], more, authors, sig }`. `key` — the values of the row's sort keys (§Result order). `total` — all
  matches of the request, disregarding the cursor. `more: true` — there are more matches after the last row; the next
  page is the same request with `after` = the last row (`id`, `variants`, `key`). Signature: `"accord/search/v0\n"` ‖
  JCS(without `sig`). `query_hash` is the hashId of the request. `authors` — the authors' passport claims disclosed at
  registration, the node's address (`url`) and the journal mirrors (`mirrors`, from the author's `accord.storage`
  record, section 13), if any.
- `records` — the records from `items` themselves and the **context** of their authors: records in force of other
  types of the same schema (for example, the profile and locations).
- `forks` (if any) — fork proofs for authors whose records would match the request (02 §Fork). Their
  records are not in `items`. A proof is verified on its own and is not covered by the indexer's signature; if it is not
  a proof, the response is rejected.
- The indexer MUST return **all** matches for the filter. `total` is their number.
  The order is **verifiable** (§Result order), not a hint.
- Results include only the versions of objects in force (by `key`) and only authors with an
  unexpired passport.

### Verification by the agent
The agent MUST verify:
- the response signature and `query_hash`;
- the signature of each record;
- that each record matches the request, including the variants listed;
- with `near` — that the author is in the area, according to the author's own signed records, and that `distance_m`
  matches the distance computed from those records;
- that the `key` of each row matches the one recomputed from the record, the rows are strictly in the
  request's order, and with `after` the first row is strictly after the cursor;
- for several pages of one result set (the **page boundary**) — that the requests are the same except for `after` and
  `limit`; the previous page has `more: true`; the cursor of the next one is exactly the last row of the previous one;
  each response is signed for its own request.

### Result order (v0.2, ADR 0025)
A paid place in the results, or a competitor "accidentally" slipping to page three, is the same concealment,
only softer. So the order is set by the **request**, not the indexer, and the agent verifies it itself.
- `sort: [key, …]` — 1 to 3 keys. A key is `{ by: "distance" }` (ascending, only with
  `near`) or `{ path, dir?: "asc" | "desc", currency? }` — a field with `filter` of type integer, money,
  datetime, string, enum or a map attribute. For money `currency` is mandatory; an amount in another currency counts as
  no value.
- Without `sort` — by distance if `near` is set, otherwise without keys.
- **The key value of a row** is taken from the signed record: the smallest (asc) or largest (desc) of the
  field's values; for a variant field, among the variants of that row; a date is in milliseconds. No value
  is `null`, and such rows go **last** in either direction. Numbers come before strings, strings are ordered by
  character codes, without language rules.
- **Ties are broken by the record id** (by character codes), then by the variant number. So the order is total: for
  one request over the same records there is exactly one correct result.
- The indexer MUST sort this way and put the key values in the `key` of each row.
- **Omission proof.** If a record matches the request, stands in order strictly after the request's cursor (without a
  cursor, from the start of the results) and, if the page has `more: true`, before its last row, but is not on the page,
  then the signed response together with a receipt for accepting that record before the response's `at` is proof that
  the indexer concealed it. It can be published as a claim about the indexer (07). The cursor is signed together with
  the request, and the page boundary is verified, so the proof also covers rows at the edge of pages.
- Ordering by "relevance", meaning or image is an extension on top: the agent cannot verify such a
  key, and such results are a hint, not proof.

A response that fails verification is discarded entirely. Signed responses SHOULD be kept:
they are evidence in case of a dispute about the indexer.

### Comparing indexers
An agent MAY ask several indexers with the same schema and compare the results. A record
that one showed and another did not is a **signal**, not proof: the participant may
not have registered with the second one, or its copies there may be out of date.

## Division of labor
- **The agent** understands the person: free text, photos, "show me 10", "same as last
  time". It turns the request into one or more **structured requests**.
- **The indexer** only finds records by a structured request: category,
  product or barcode, attributes, search area, text. It does not make the choice.
- An indexer MAY support fuzzy or semantic search (by text, by
  image), but even then the result is candidates, not a decision.

## Without an indexer: own node list (ADR 0011)
- An indexer is not required for a deal. An agent MAY know nodes itself: the person adds them by link.
- A node MUST serve the schemas it writes records under: `accord.schemas.get` → `accord.schemas`, body
  `{ schemas: [schema body] }`. The agent MUST compute the schema id itself as the hash of the body.
- The agent MUST check the node's passport (presentation on request, section 09) against its trusted
  accreditors. It SHOULD be subscribed to the journals of accreditors and verifiers, like an indexer
  (§Passport revocations): a node with a revoked passport drops out of the list immediately.
- The agent searches the copies of the records of its list with the same matching as when verifying an
  indexer's response (§Verification by the agent). The own node list does not take part in comparing indexers.

## Requirements (draft)
- An indexer MUST store records together with their signatures so that the agent can verify them itself.
- An agent MUST verify the signatures and currency (whether the record has been revoked) of the records received
  from an indexer.
- An agent MAY query several indexers and merge the results.
- A participant MAY send new records to indexers itself (push), or the indexer
  fetches the journals itself (pull).
- An agent MUST NOT tell an indexer an exact address. For geography — only a **search
  area** (a district, a coarse point).

## Indexer honesty (draft)

In general it is impossible to prove that an indexer showed **everything**. But concealment of
goods can be made detectable and provable:

1. **Receipt.** On accepting records, the indexer MUST return a signed receipt:
   "the journal has been read up to record X, such and such were accepted" (see §Receipt). This gives the shop proof
   that the indexer knew about the product.
2. **Signed response.** A search response MUST be signed by the indexer and contain
   the request hash and the time. The response then cannot be denied later.
3. **Verifiable order.** The response is the full set of matches for the filter (page by page) in the
   order that the request set and that the agent recomputes from the records (§Result order).
   Omitting a match is a violation, not "that is how it got sorted".
4. **Self-check by the shop.** A shop's node MAY search for its own products at the indexer — for example,
   by subscribing to its own request (§Query subscription) or when it doubts the results. The receipt
   plus a signed response in which the product should be within the page but is not make a ready
   proof.
   It can be published as a claim about the indexer (section 07).
5. **Cross-check.** An agent MAY compare the responses of several indexers.
   Discrepancies are a signal for the indexer's reputation.
6. **Snapshot commitment** (later). The indexer publishes the root of a Merkle tree
   of all accepted records. This allows completeness to be checked by sampling.

## Admission rules (v0)
A general mechanism against spam and junk: an indexer accepts records by **public rules**, not at its discretion.
- The rules are an `accord.admission` record in the indexer's journal: `{ rules: [rule, …] }`, the latest one is in
  force. The request `indexer.admission` → the response `indexer.admission_rules` with `{ rules }`: the author's agent
  sees the rules before publishing.
- A rule for one record type: `{ type, who?, anchor?, key?, active?, per_hour?, unique?, bond? }`:
  - `who` — the passport kinds with which the record is accepted;
  - `anchor` — the anchor's sphere (ADR 0012): all limits are counted **per person** by the claim `anchor_<sphere>`,
    however many accounts they have; an organization is counted by its registration number. Without an anchor — refusal;
  - `key` — the field by which the record is updated: a new version of the same record does not count as a new one;
  - `active` — records in force per person; `per_hour` — new records per hour per person (the time is that of acceptance
    by the indexer, not the time in the record); `unique` — a field whose value is unique among a person's records in
    force;
  - `bond: { field, deposit }` — a bond for the record under the bond/v0 profile: the field `field` holds the id of the
    deal with the indexer. Without a locked bond the record is neither accepted nor shown.
- Checking the limit and counting the new record MUST be atomic per person anchor: two accounts of one person
  registering at the same time do not both get past the limit.
- An indexer MUST refuse only under its published rules and schemas; the refusal with its reason is in the receipt.
  Authors can always take down their own record.
- What counts as "in force" is known to the sphere (term, status); the rules are general. Example: a classifieds board
  (`accord-indexer/examples/board`).
- The price of spam is people and money, not accounts: a new did gives nothing, there is one anchor per identity
  document; the bond is lost by an arbiter's ruling.

## Search subscription (v0)
The indexer's work is paid for by whoever searches (ADR 0011, 0055). Participants' registration and places in the
results are not for sale.
- **Pricing** — an `accord.pricing` record in the indexer's journal, the latest one is in force:
  `{ free_per_hour: n | null, plans: [{ id, title, period_ms, price: { amount, currency }, searches: n | null }] }`.
  The request `indexer.pricing` → `indexer.pricing.list` with the same pricing.
- **Search pass** — `{ v: 1, issuer, holder, plan, from, until, searches, sig }`, the indexer's signature is over
  `"accord/search-pass/v1\n"` ‖ JCS(without `sig`). `holder` is the agent's one-time key, not its did; `searches` is how
  many searches there are in the period (null — uncounted). The holder obtains the pass with the request `indexer.pass`
  → `indexer.pass.issued`, signed with the `holder` key.
- **A search with a pass** is signed with the `holder` key. The indexer admits a search if the sender has a valid
  pass with searches left; otherwise it refuses with `payment_required`. Each page is one search.
- **The free share is for a person** (ADR 0118). `free_per_hour` is given once an hour per passport: `indexer.free { person }` →
  `indexer.pass.issued` with a pass of the plan `free` until the end of the hour (hours are counted from the Unix epoch). `person = { proof,
  inputs, members }` as in section 07 §Person's vote, with `scope = 2^43 +` the first 40 bits of SHA-256(`"accord/search-person/v1\n"` ‖
  indexer ‖ `"\n"` ‖ hour) and `msg` from the same line with `"\n"` ‖ the sender's key added. The indexer MUST refuse a tag already seen this
  hour, a proof for another key and a list not confirmed by a network it trusts. It does not learn whose passport it is, and tags of different
  hours and indexers cannot be linked.
- An indexer MAY also admit those who have shown no passport, up to `free_per_hour` per key; it MUST then have one limit for all of them
  together, since a new key costs nothing. This limit MUST NOT touch the share of those with a passport.
- Results MUST NOT depend on whether the requester pays: the completeness and order rules (§Indexer honesty) are the
  same, and the response is verified in the same way.
- An indexer MUST NOT charge for registration or for a place in the results: the request sets the order, and the agent
  recomputes it.
- How to take payment is up to the indexer. An example is the `search-pass/v0` profile (`spec/domains/search-pass`): a
  deal through network escrow, with the payout to the indexer on the fact "pass issued".
- **Unlinkable payment (ADR 0066).** The agent SHOULD conduct the payment deal under a one-time identity — the
  `holder` key: it is used for the quote request, the offer and the payer role; and pay from a one-time wallet of the
  same key (section 12 §Shielded wallets). The indexer then sees the searches of the pass key and its payment, but not
  the person's did, their address or any link to other passes. The indexer MUST NOT require the payer's passport.
- What remains visible: the number of searches and their times on one pass (that is one period of one key) and the
  network address, if the agent does not hide it itself.

## Removal by court decision (v0, ADR 0062)
An indexer holds copies of other people's records and serves them in search. It can stop holding and serving a record by
a court warrant, and only that way. The mechanism is the same as for storage (section 13 §Removal by court decision).
- **The warrant** is as in section 11 §Warrant with `scope.remove = { records, author }`: ids of records in the journal
  of `author` (up to 100); `to` is the indexer. An indexer holds no files: a warrant without `records` — `bad_request`.
- `indexer.remove { warrant }` → `indexer.removed { record }`. Anyone can deliver the warrant; the court's signature is
  what counts. The indexer MUST check the warrant (signature, term), that it was issued by a court on the indexer's list
  (`courts`, the indexer's jurisdiction) and that `to` is this indexer. Otherwise — `forbidden`.
- **Execution.** The copies of the records are erased. The indexer MUST NOT serve them any longer in search, in a query
  subscription or among reviews. A record that arrives from the author again is not accepted: in the receipt it appears
  in `rejected` with the reason "removed by court decision" and the warrant id — including a record that was being
  accepted at the moment the warrant arrived. An `accord.review` record signed with a role key is removed in the same
  way: `author` in the warrant is that key.
- **Transparency.** The indexer MUST record the execution in its journal:
  `indexer.removed { warrant, records, author, at }`. Anyone can see what stopped being served, when and by whose
  warrant.
- For the record to be found again, the author would have to publish it anew, and the new record will get a new id. If
  it has the same content, a new warrant is needed: the court decides on content, while the protocol executes by id.

## Open questions
- Ranking, semantic search and image search are extensions on top of v0.
- If an indexer must return the full set, how should huge results be limited?

## Attributes by category (v0)
- A record type MAY describe `attribute_sets: { by, listing_field?, sets }`:
  - `by` — the discriminator field (for example, `category`);
  - `listing_field` — the listing's map field for its attributes;
  - `sets` — sets by discriminator value.
- **Categories are hierarchical, separated by dots.** For `apparel.shoes` the sets `apparel` and `apparel.shoes` apply:
  the more specific one adds to and overrides the general one.
- **A set:** `{ listing?, variant?, strict? }`. An attribute is
  `{ type, required?, values?, min?, max?, unit?, axis?, filter? }`.
  - Types: `string`, `integer`, `boolean`, `enum`, `date` (YYYY-MM-DD), `set` (a list of values from `values`).
  - `axis` — a variant axis (size, color, volume). Allowed only for a variant attribute from `variants.axes`.
  - `strict` — undescribed attributes are not accepted.
- The indexer MUST check attributes when accepting a record. If there is not a single set for the discriminator
  value, attributes are not checked.
- **Search:** the `none` filter — no value along the path is in the list (for example, "without nuts":
  `specs.allergens`). If there is no value, the record matches.
