# 09. Verification and accreditation

Decision: `accord-project/decisions/0006-verifiers-and-accreditation.md`.

## Purpose
How a participant proves that a real person or organization stands behind its key, while
leaving no traces by which it could be tracked.

## Participants
- **Accreditor** — the root of trust. Keeps a **public** journal of accreditations
  of verifiers. In the concept there is one, in the role of the state.
- **Verifier** — checks a person (agent) or an organization (node) and issues a
  **passport**. Signs it with its own key. Keeps a **public revocation log**.
- **Holder** — keeps the passport and the disclosable claims itself (agent, node).
- **Verifying party** — an indexer, shop or agent to whom the passport was presented.

## Chain of trust

```
Accreditor ──(accord.accreditation record: "V is accredited for kinds ... from ... to ...")──► Verifier V
Verifier V ──(passport, signed by V)──► Holder
Verifying party: passport signature → V was accredited at the time of issue and is accredited now → the accreditor is on my
                 trusted list → the passport is not revoked and not expired
```

The accreditor does not issue the verifier a separate key. Accreditation binds the verifier's own did to the role of
verifier.

## What is public and what is not

| What | Where | Public |
|---|---|---|
| Accreditations and their revocations | Accreditor's journal | Yes: verifiers are organizations |
| Issued passports | In the holder's hands; the verifier keeps internal records | **No** |
| Passport revocations | Verifier's revocation log | Yes, but only the passport number |

The passport number is a random value. It says nothing to anyone who has not seen the passport itself.

## Passport (v0)

A passport is not a journal record but a separate signed document.

| Field | Purpose |
|---|---|
| `v` | `0` |
| `id` | 16 random bytes, base64url. The passport is revoked by it |
| `kind` | `person` (a person stands behind the agent), `organization` (an organization stands behind the node), `vehicle` (a vehicle, ADR 0012) or `device` (a device — camera, phone; §Capture proof) |
| `issuer` | Verifier's did |
| `subject` | Holder's did |
| `audience` | `null` or the did of the only recipient (**audience-bound passport**) |
| `issued_at`, `expires_at` | Validity period, RFC 3339 UTC |
| `digests` | Sorted hashes of the claims, without repeats |
| `sig` | Verifier's signature: `"accord/credential/v0\n"` ‖ JCS(passport without `sig`) |

### Selective disclosure
- Each claim is `{ salt, name, value }`. The claim hash is
  `sha256:` + hex(SHA-256(JCS({ salt, name, value }))). The salt is 16 random bytes.
- The passport contains only hashes. The holder keeps all the claims and shows selected ones.
  The others cannot be learned or guessed: the salt prevents it.
- The verifier MAY add **decoys** — hashes without claims. Then the number of hashes does
  not tell how many claims the passport has.
- The verifier SHOULD issue derived claims ("over 18", "over 21")
  so that the date of birth is not disclosed.

Recommended claim names (not mandatory):
- `person`: `human`, `age_over_18`, `age_over_21`, `name`, `birth_date`, `address`,
  `document`;
- `organization`: `organization`, `legal_name`, `registration_number`, `address`.

### Presentation
- A presentation is an envelope (section 10) of type `accord.credential.present` from the holder
  to the recipient. Body: `{ credential, disclosures }`.
- The verifying party MUST make sure that the envelope's `from` matches the passport's `subject`.
  The envelope signature proves that the holder itself is presenting. The envelope's `to` and lifetime
  prevent the presentation from being forwarded to third parties.
- A passport with claims MAY also be inside other messages, for example together
  with a deal offer. The verification rules are the same.
- **Presentation on request.** The verifying party MAY ask for a passport to be presented: an
  `accord.credential.request` envelope, body `{ claims: [claim names] }`. The response is `accord.credential.present`
  to the verifying party as the recipient. The holder MUST disclose no more than it agrees to show everyone, and MAY
  disclose less than requested. An organization's node SHOULD answer such a request: this is how an agent checks
  a node found without an indexer (section 03, ADR 0011).

### Audience-bound temporary passport
For cases where the recipient needs personal data, for example identity document data.
The verifier issues a passport with `audience` = the recipient's did, with a short lifetime and only with
the required claims. If necessary, it checks the person again. Such a passport is not valid for
another recipient.

What has been disclosed, the recipient already knows. By default the agent SHOULD disclose the minimum and
ask the person before disclosing personal data.

### Unlinkability
If one did and one passport are shown everywhere, recipients can pool their data and
link the person's actions.

**Copy batch of a passport (ADR 0065).** The verifier issues the holder copies of its passport to one-time keys:
- `verifier.copies { credential, disclosures, keys }` →
  `verifier.copies.issued { copies: [{ credential, disclosures }] }`. The holder asks: the envelope is from the
  passport's `subject`. `keys` — 1 to 20 distinct one-time keys, not the holder's did. `disclosures` — the claims from
  the original passport that will pass into the copies. The verifier does not keep claim values after issuing, and
  checks each disclosure against the hash in the original passport. The verifier MUST refuse if the passport is not its
  own, or is revoked, expired or audience-bound.
- A copy is an ordinary passport (§Passport): `subject` is a one-time key, with its own `id`, its own salts, the same
  number of decoys and its own signature. `issued_at` is the start of the UTC day, but no earlier than a boundary common
  to the whole verifier (for example, its first issued passport): otherwise it might not yet have been accredited at
  that moment. `expires_at` is the start of the day on which the original passport ends. The time on copies is the same
  for all holders within a day and does not link them.
- A copy is presented like any passport (§Presentation): the envelope is signed with the copy's one-time key, and the
  verification is the same. The verifying party needs nothing new.
- The agent SHOULD show each copy to only one verifying party (the same copy to the same party) and disclose the
  minimum. A unique claim (document number, name) disclosed to two verifying parties links them by itself.
- **Revocation.** The verifier remembers the copies' ids with the passport and revokes them with the same record:
  `accord.credential.revoke { credential, reason, copies }`. The price: after revocation, those who hold copies can
  learn that the copies belonged to one person. Before revocation, presentations cannot be linked.
- Many copies are needed, each with a post-quantum signature; when they run out, the holder asks for new ones. There is
  no linking by cryptography; zero-knowledge proofs are not needed for this.

**Copy batch of a document (ADR 0040).** The issuer of a holder document MAY issue it as a batch of copies
(`draftDocumentBatch`): each copy has its own one-time holder key, its own `id`, its own salts and decoys and its own
signature. The time of issue is rounded to a day, the expiry to whole days. Then two verifying parties that received
different copies see nothing in common except the disclosed fields and the issuer's passport.
- The agent SHOULD show each copy to only one verifying party and disclose only the required fields; a field
  unique to the person (license number, student record number) disclosed to two verifying parties links them by itself.
- When the copies run out, the holder asks the issuer for new ones to new keys (with its own did: they were issued to
  it).
- The holder proof MUST be made out to the verifying party and to a challenge tied to the request (`for`, `challenge`):
  the verifying party cannot forward what it received to someone else in its own name.
- Revocation is by the status tag of each copy; the issuer SHOULD revoke all copies at once. An observer of the network
  sees only that N tags were revoked at the same time, not which verifying parties hold them.

## Reputation anchor (v0, ADR 0012, 0067)
An anchor is a person's pseudonym in a sphere, based on a document that is issued once in a lifetime:
`anchor:<sphere>:<hex>`. It is computed by the accreditor with its sphere key, but the accreditor does not see the
document number: the input is blinded (VOPRF, RFC 9497, suite `ristretto255-SHA512`).
- Input: `country ‖ "|" ‖ number` — the country as two ISO 3166 letters, the number without spaces, in capitals, no
  longer than 64.
- Having checked the document, the verifier blinds the input and sends `accreditor.anchor { sphere, blinded }`.
  The accreditor answers `accreditor.anchor_value { evaluated, proof, key }`, and the verifier removes the blinding. The anchor
  is the VOPRF output in hex.
- The verifier MUST check `proof` — that `evaluated` was made with the key `key` — and remember the key of a sphere: a different
  key later MUST be refused. With a separate key for one request the accreditor could mark a person or break the match of
  anchors.
- The accreditor MUST answer only a verifier that it currently accredits, and MUST NOT accept a number in
  the clear. The sphere key is `DeriveKeyPair(accreditor's seed, "accord/anchor/v1/" ‖ sphere)`; the seed never leaves
  the accreditor.
- Properties:
  - the accreditor learns neither the number nor the country, and it cannot link two requests for the same number: the
    blinding hides the input unconditionally, including from a quantum adversary and retroactively;
  - without the sphere key the anchor cannot be computed, so numbers cannot be brute-forced: passport holders and
    indexers see the anchor but not the number;
  - one document has one anchor across all verifiers of a sphere, and the anchors differ between spheres.
- **The person on a network** (ADR 0163). A verifier with the role `people` (section 12 §Roll of people) puts the anchor of the sphere `network` into a person's passport as `anchor_network`: by it a network counts people, not passports.
  A verifier MUST NOT issue it by any document but one that is issued once in a lifetime, and MUST have seen that document.
- Limitation: the secrecy of the sphere key rests on the discrete logarithm problem. A quantum adversary that obtained
  the accreditor's answer to its own request (that is, an accredited verifier) could compute the key and, by trying
  numbers, learn whose anchor it is. The public key gives nothing more than such an answer does, but it SHOULD NOT be
  published: only accredited verifiers see it.
  Replacement with a post-quantum OPRF is an open question.

## Applications and decisions (v0)
- Application: `verifier.apply` (for a passport), `accreditor.apply` (for accreditation).
- `verifier.apply { kind, claims }` → `verifier.application { id, status, reason, sealed? }`; `status` is `pending`, `approved` or `rejected`. With `approved`, `sealed` holds
  `{ credential, disclosures }`. The decision MAY already be in the answer to the application.
- **The decision comes by itself:** the applicant subscribes with the stream `verifier.watch` /
  `accreditor.watch` `{ id }`. First comes the current state, then the decision
  (`verifier.application` with `sealed` — the passport and claims sealed for the applicant, or `accreditor.application`) at
  the moment the operator made it. The protocol has no request for the state of an application: after
  reconnecting, the subscription immediately sends the current state.

- An applicant needs the verifier's keys before its first message: it takes them from the card (section 10 §Introduction by link).
- `claims` in an application MAY be sealed for the verifier (section 04 §Private terms) and SHOULD be: an envelope is signed, not
  encrypted. The request for copies and its answer are sealed in the same way (`{ sealed }`).
- A verifier MUST limit the size and number of applications and the number of copies on one passport (500 as a guideline).

## Records in public journals (v0)

| Type | Author | Body |
|---|---|---|
| `accord.accreditation` | accreditor | `{ verifier, kinds: ["person" \| "organization" \| "vehicle" \| "device", …], valid_from, valid_until, deposit, name?, url? }`; `url` is the verifier's address: it is used to subscribe to its journal (§Passport revocation — how it becomes known) |
| `accord.accreditation.revoke` | accreditor | `{ accreditation: <record id>, since, reason }` |
| `accord.credential.revoke` | verifier | `{ credential: <passport id>, reason }` |

- **Stake** (ADR 0165). `deposit` is `null` or the verifier's stake in the Accord Network: `{ chain, id, amount, currency, judges? }`. An accreditor MAY require one: the application is then `accreditor.apply { …, stake: { id } }`, checked as for an arbiter (section 06 §Accreditation of arbiters).
  Who takes the stake and how — section 06 §Judging a stake. Reasons are, for example, a passport for a person who does not exist or somebody else's anchor.
- An accreditation MUST be in force both at the time of issue and now. `issued_at` is the word of the verifier: if the
  accreditation is revoked because its key was stolen, the thief dates passports as it likes. So when an accreditation is
  revoked or expires, all passports issued under it stop being accepted; the holders get new ones from another verifier.
- `since` in an accreditation revocation is the moment from which the accreditation is not in force. The revocation counts only
  in the journal of the accreditor that gave the accreditation, whichever of the two records was read first.

## Passport revocation — how it becomes known
- A verifier's revocation log is a public chain (section 02). A revocation cannot be hidden from some
  and shown to others: that is a fork, and a fork is provable.
- The verifying party SHOULD be **subscribed over WebSocket** to the journals of trusted
  accreditors and verifiers (section 10). Then the revocation of a passport or accreditation
  arrives at the moment of publication, not at the next check.
- Before an important step (signing an agreement) the verifying party SHOULD update its copy.
- Passports SHOULD be given a short lifetime. This limits the harm from a missed
  revocation.
- A passport revocation lists in `copies` everything issued on the passport: copies (§Copy batch of a passport) and user
  credentials for AP2 mandates (14 §Mandates from a user credential). They are revoked together with the passport.
- If a key is stolen, the holder goes through the verifier's check again. The verifier revokes
  the old passport and issues a new one to a new key.
- The verifier MUST mark the passport as revoked before it finishes writing the revocation to the journal, and must not
  issue copies or user credentials on it from that mark on: otherwise a copy issued while the revocation is being
  written would not get into `copies` and would remain valid.
- The signature of a passport, a copy or a user credential is verified with the verifier's key set at the time of issue
  (`issued_at`, `iat`; section 01 §Key rotation).

## Holder documents (v0)
ADR 0014. A document is a record about its holder that is issued by one or more parties and kept and presented by the
holder. The core does not know the kind of document: the kind and fields are set by the issuer with its own schema
(section 03).

```
{ v: 0, id, type, schema, holder, issued_at, expires_at, digests, uses, transfers, jurisdiction?, sigs: [{ by, sig }] }
```

- `type` — the document kind from the issuer's schema; `schema` — the schema id or null.
- `digests` — salted hashes of the fields, as in a passport: `H({ salt, name, value })`, sorted, and there MAY be
  decoys.
- `jurisdiction` — the code of a jurisdiction of the network (section 11) whose courts may annul the document (§Revocation); absent — only the signers
  revoke it. It is signed like the other fields.
- `uses` — `{ count, interval_ms }` or null: how many times the document can be used and the minimum interval between
  uses.
- **Signatures in order.** Signature i is over
  `"accord/document/v0\n" || JCS({ doc: <fields without sigs>, prev: sigs[0..i-1] })`: each next one signs the document
  on top of the previous ones. One party MUST NOT sign twice.
- **A presentation** is `{ document, disclosures, signers }` in an envelope from the holder (`holder`):
  - `disclosures` — only the required fields;
  - `signers` — the signers' passports with disclosed claims; they are verified as passports (chain of trust above).

  The verifying party MUST verify the signatures, the holder, the validity period, the fields and the signers'
  passports. Which signers to require is decided by the rules of the sphere or of the verifying party itself.
- **Document use.** The tag of the n-th use is `H({ document: H(<fields without sigs>), use: n })`. The network
  transaction `document.use`: `{ tag, after?: { tag, ms } }`. The network MUST reject:
  - a repeated tag;
  - `after` without an accepted previous tag;
  - a use earlier than `ms` after the previous one (by the network's clock).

  The use is recorded by whoever provides the goods or service — at the moment of providing them.
- **Transfer (ADR 0016).** `transfers` — how many times the document can be transferred; 0 means it is not transferable.
  - A transferable document is issued to the holder's one-time key. The issuer MUST register it in the network with the
    transaction `document.register { tag: H({ document: H(<fields without sigs>), holding: true }), holder, transfers
    }`. Registration is kept by the pair (issuer, tag): someone else's entry under the same tag does not take the
    issuer's place.
  - A transfer is `document.transfer { tag, issuer, to }`. It is signed by the current holder. The network MUST reject a
    transfer that is not from the current holder or exceeds `transfers`.
  - The verifying party MUST take the holder of a transferable document from the network — from the registration by the
    document's signer — and not from the `holder` field.
- **Holder proof.** `{ tag, at, nonce, by, for?, challenge?, sig }` — a signature under the domain
  `"accord/holder-proof/v0\n"` over the JCS of all fields except `sig`; as a string for transmission over a network it
  is `accordhold:<base64url JSON>`.
  - `tag` — the tag of a transferable document, or the document's digest if it is not transferable.
  - `for` — whom it is made out to (the verifying party); `challenge` — the entry challenge over the near channel
    (below).
  - The proof is good for 5 minutes.
  - The verifying party MUST check `by` against the current holder and `for` against itself; a proof without `for` MUST
    NOT be accepted. The verifying party SHOULD issue a `challenge` for each request and check it: without it the proof
    can be replayed to the same verifying party within 5 minutes, so without a challenge the verifying party MUST
    remember the `nonce` of accepted proofs for that period.
- **Entry over the near channel (v1, ADR 0027).** At an entrance the proof is not shown as an image: the issuer's
  turnstile challenges the phone over Bluetooth LE or NFC (the frames and the ping-pong round trip are as in a meeting,
  05 §Meeting over the near channel).
  - The challenge is `{ t: "entry", v: 1, challenge, venue, at, sig }`: `venue` is the issuer's key, `sig` is its
    signature over `"accord/entry-hello/v1\n"` ‖ JCS({ venue, challenge, at }). The phone MUST verify the signature and
    freshness (a minute) and offer only documents signed by `venue`.
  - The person chooses the document and consents; the phone sends `{ t: "present", hint }`, `hint` = the first 16 bytes
    of SHA-256(`"accord/entry-hint/v1\n"` ‖ tag ‖ `"\n"` ‖ challenge). The turnstile uses it to find the document among
    those issued; an outsider learns neither the document nor the holder.
  - The channel key K = SHA-256(`"accord/entry-key/v1\n"` ‖ tag ‖ `"\n"` ‖ challenge). First the turnstile measures the
    round trip, then (`{ t: "go" }`) the phone does; the longest round trip for each is no more than 30 ms.
  - The phone sends `{ t: "proof", box }` (AES-256-GCM with the key K): a holder proof with `for` = `venue` and this
    `challenge`. The turnstile MUST verify it as a holder proof, including `for` and `challenge`, and then record the
    document use; the answer is `done` or `refuse`.
- **Revocation (ADR 0039).** The status tag is `H({ document: H(<fields without sigs>), status: true })`. A signer of
  the document revokes it with the network transaction `document.revoke { tag }` (section 12). The network stores who
  revoked it; without the document the tag cannot be linked to it.
  - A document is revoked if the network has a revocation under its tag **from one of the signers or from a court of the
    document's `jurisdiction`** (a member with `court: true` in the network's genesis, section 11, ADR 0160). Someone else's
    revocation under the same tag means nothing. The network accepts them all: it does not know the document.
  - A court annuls a document by a ruling that is in force and SHOULD append `court.annulled { tag, case, at }` to its journal. It MUST NOT put the document there.
  - The verifying party MUST check for a revocation in the network at the moment of presentation (`/revocations`) if the
    rules of the sphere or its own require it. Whoever relies on the document for longer (issued its own document on it,
    keeps an account open) MUST learn of a revocation from the `document` event in its network subscription, not by
    re-checking on a timer.
  - Whoever issued a document on the basis of another SHOULD revoke its own as soon as the supporting document is
    revoked.
  - A revocation is final: to restore a document means to issue a new one.
- **Power of attorney** — a document of kind `accord.power`, which the core knows (section 04 §Deal by power of
  attorney, ADR 0096).
- **Collection by the holder.** The message `accord.document.fetch` from the holder to the issuer. The response
  `accord.documents` is the holder's documents, sealed for the holder.
- **Tags are not secret.** Anyone who has seen a document can compute its use, revocation and holding tags. So a revocation counts
  only if made by one of the signers or a court of its jurisdiction, a registration of the holder only if made by the issuing party, and a use is recorded with
  who made it: a use by someone other than the party the document is shown to is a matter for the issuer, not a used document.
- **A holder proof MUST name whom it is for** (`for`); one without it, or for another party, MUST be rejected. In person it is made
  for a fresh challenge.

## Capture proof (v0)
A device (camera, phone) with its own key and a passport of `kind: device` signs the digest of the picture,
the time and the place at the moment of capture. The device passport is issued by a verifier accredited for `device`
(usually the manufacturer): the key is created in the device's secure module and never leaves it. The core does not know
where the proof will be useful: it proves only "this file was captured by this device at such a time and in such a
place".

```
{ v: 0, device, hash, taken_at, zone, sig, credential, disclosures }
```

- `hash` — sha256 of the picture file, `sha256:<hex>`; `zone` — `{ lat_e6, lon_e6 }` or null.
- `sig` — the device's signature: `"accord/capture/v0\n"` ‖ JCS({ v, device, hash, taken_at, zone }).
- `credential`, `disclosures` — the device passport and disclosed claims (usually manufacturer and model).

The verifying party MUST verify the device signature and the passport (§Chain of trust) as of the moment `taken_at`;
`taken_at` MUST NOT be in the future (with a tolerance for clocks). A revoked device passport means that its key is no
longer trusted: proofs from it MUST NOT be accepted. Whether the place and time are close to what the record claims is
decided by whoever is checking (the rules of the sphere).

The string form for record fields: `"axc0."` ‖ base64url(JCS(proof)).
- `taken_at` is the word of the device. Its passport MUST be valid both at that time and when the proof was received: a device
  with an expired or revoked passport could otherwise date a shot back.

## One-time tokens (ADR 0114)
A right to one action that does not show who is acting: the issuer gives a batch without seeing the tokens, later recognizes any of
them and cannot tell whom it gave it to. A VOPRF, RFC 9497, suite `ristretto255-SHA512`, VOPRF mode.

- **The key** is for one purpose and period (`scope`): `DeriveKeyPair(seed, "accord/tokens/v0/" ‖ scope)`. The issuer MUST publish the public
  key in a public record of its journal, the same for everybody. The holder MUST check it there before asking for a batch.
- **A batch**: the holder draws random `t` of 32 bytes, sends the blinded elements `blinded [1…100]`; the issuer answers `{ evaluated, proof }` —
  one proof for the batch. The holder MUST verify the proof and MUST NOT use the batch if it fails. A token is `{ t, w }`, where `w` is the
  function's output. All values are base64url.
- **Use**: the issuer recomputes `w` from `t` (in constant time), and MUST keep used `t` until the key's period ends: a second
  use is refused. A token is a bearer one: it is not bound to a key, whoever shows it first uses it.
- Blinding hides the link unconditionally, including from a quantum adversary and retroactively. Forgery rests on the discrete
  logarithm: tokens MUST NOT stand for identity or for money directly, and a key's period SHOULD be short.
- Which right a token gives and what happens to unused ones is defined by the profile.

## Test vectors
[../test-vectors/v0/credentials.json](../test-vectors/v0/credentials.json)

## Deferred
- A "certificate of validity" that the holder attaches itself (without a request to the network at the moment of
  presentation).
