# 0020. News: facts from sources, the feed at the agent, responses to others' records

- Status: accepted as a direction
- Date: 2026-11-27

## Context
Today news works like this: a publication selects and presents the material, a platform decides what to show, and the
comments lie with that platform and are deleted by it. A person's agent changes this. It does not need a ready-made
presentation: it needs **verifiable facts** — what, where, when, who reports it and what it is based on. The agent will
put the news together for its person itself: briefly or in detail, as text or by voice, in their language.

Comments, reactions and fact checks are needed not only by news. This is a general case: "a participant about someone
else's record". It will also serve a listing, a post and a participant's profile.

## Decision

**In the core: the response.** A standard core schema `accord.responses` with three record types:
- `response.comment` — a comment; `parent` — a reply to another comment (a discussion tree);
- `response.reaction` — a reaction (the indexer sets the vocabulary of values); an author has one per record, a new one
  replaces the previous one;
- `response.check` — a check: a conclusion (`confirmed` | `disputed` | `misleading` | `unverifiable`), text and
  evidence (records, links); an author has one per record.

A response is a record in the journal of whoever wrote it. Nobody but the author can delete it: there is no central
server. What to show is decided by the indexer (by its rules), the source (on its side) and the person's agent (to their
taste). The indexer publishes the response schema next to its own schemas, and responses are found by the same search
(`about` = record id).

A schema's object key can now be not only a string but also a reference to a record or a did: this is how a reaction is
"one per record".

**In the core: query subscription.** The stream `indexer.query.watch`: the agent opens it with a search query, and the
indexer sends every new record matching the query at the moment of admission (`indexer.query.match`). The record is
signed by its author, and the agent verifies it itself: the signature and that it matches the query. There is no "what's
new" polling.

**In the core: a search area by the record's place.** `near.on: "record"` is the distance to the place of the found
record itself. The default (`author`) is the distance to any of the author's locations (this is how nearby shops are
found). A news source has facts from different places, and otherwise all its facts would turn out to be "nearby".

**The "news" sphere is an example** (schema `news`):
- a **source** is a participant with its own journal: an editorial office, a service, a press office; profile
  `news.source`;
- a **fact** `news.fact`: what, the kind of event, sections, tags, the place (`zone` and a name), when, the language,
  what it is based on (`based_on`), evidence;
- a **story** `news.story`: a presentation of facts — a report, an analysis or an opinion (`form`), with references to
  the facts. An opinion is marked as an opinion by the schema, not by words;
- a **correction** is a new record with the same `code` and a note of what has changed; the old one stays in the journal
  and is visible to the agent; a **withdrawal** is `status: withdrawn` with a reason.

**The feed is at the agent.** A source is the own node list (a direct subscription to the editorial office's journal); a
topic is a query subscription at indexers. The agent merges facts about one event (the same kind, close in time, close
in place) into a card and counts **independent confirmations** by anchors: two accounts of one editorial office are one
source, and a retelling of someone else's fact (`based_on`) does not count.

**The news indexer's rules (example):**
- a response only to a record it has;
- a reply only to a comment on the same record;
- the limit of comments per hour per person goes by anchor, not by account;
- one reaction and one check per person per record, however many accounts they have;
- reactions come from its vocabulary.

The anchor for the `news` sphere is issued by the identity registry, as for tickets and the classifieds board.

**Second step (2026-11-27):**
- **Eyewitness** — a person reports a fact from their gateway under their anchor; the name is not visible. The indexer's
  rules (example):
  - an eyewitness's fact must have a place and at least one piece of evidence;
  - no more than N new facts per hour per anchor;
  - stories and source profiles are published by organizations.

  An eyewitness is as much an independent source as an editorial office.
- **Paid story** — the journal has the introduction and the price (`price`), and the source sells the full text. The
  mechanism is the same as for digital purchases (ADR 0017): a purchase forever, access is a named document, the text is
  given out on a fresh holder proof. **The agent pays by itself under the person's rule**: so much per month and no more
  than such an amount per story. Beyond the rule the agent asks the person. What has been bought is not paid for a
  second time.
- **Translation** — a record `news.translation` (`of`, `lang`, the text). A translation is signed by whoever made it:
  that can be the source itself or another participant.
- **Scheduled publication** — the source sets a one-shot trigger for a date. Until then the record is nowhere, not even
  in its journal, so it cannot be read ahead of time.
- **Trusted checkers** — a list of anchors kept by the person. The agent shows their conclusions separately, and other
  checks as a number.

**Third step (2026-11-27):**
- **In the core: capture proof** (spec 09). A new kind of passport, `device`: a device (camera, phone) with its own key
  in a secure module; the passport is issued by a manufacturer accredited for devices. At the moment of capture the
  device signs the hash of the shot, the time and the place. Anyone can verify it: the device's signature, the passport
  at the moment of capture, that the passport has not been revoked (if the key is stolen, the manufacturer revokes it,
  and shots from the device are no longer trusted). It is useful not only for news: a rental act, a complaint, evidence
  for an arbiter.
- A fact has the `captures` field. The news indexer does not admit a fact with an unverifiable capture proof. The agent
  verifies it itself and considers a fact supported if it was shot near the place and time of the fact; the event card
  shows how many of these there are.
- **Responses at the source.** The source has a query subscription at the indexer: responses to its records reach it at
  the moment of admission; it keeps them on its side and replies with its own comment. The agent marks such a reply
  "from the source".
- **Embargo.** The source gives a record to partners in advance — sealed for each of them and signed. On the date the
  record comes out in the journal, and partners receive a notice with the signed record itself: a prepared translation
  comes out in the same second. The partner needs no timer.

## Consequences
- Comments cannot be deleted "from the server", but they can be left unshown. This is decided by those who show them,
  not by a single platform owner.
- Inflating reactions and comments from many accounts of one person does not work: the count goes by anchor.
- A person's AI can write the news itself, with a reference to a signed fact behind every statement. A statement without
  a reference is immediately seen as its own.
- The risk of a "bubble" (the agent shows only what is pleasant) is a matter for the person and their agent. The
  protocol does not decide for a person what to read.
- **Deferred:**
  - ~~an eyewitness's bond~~ — done as optional, ADR 0021: with a bond the limit is higher, a false fact on a complaint
    is a dispute before the arbiter;
  - tracing a leak under embargo (a distinct mark in each partner's copy).

## Alternatives considered
- Comments as part of the news schema — they would have to be repeated in every sphere.
- Comments in the source's journal — the source would decide what is said about it and could delete what is inconvenient.
- Counting confirmations at the indexer — possible; but the agent counts by itself from verified records and does not
  have to take anyone's word.
- The indexer merges events — possibly later as an indexer's service; the agent comes first.
