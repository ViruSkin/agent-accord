# 13. Storage

Status: **v0**. Implementation: core — `accord-core/src/storage.ts`, service — `accord-storage`. Decision: ADR 0032.

## Purpose
Storage holds and serves on behalf of a participant what the participant cannot or does not want to serve itself:
- a **journal mirror** — when a node or device is offline, or there are more readers than the node can withstand (the
  storefront of a shop with a million buyers, a channel with a large audience, the journal of a person whose gateway is
  off);
- **files** — photos, videos, documents attached to records and deals.

Storage **does not need to be trusted**: journal records are signed by the author and verified as a chain (section 02),
a file is verified by its digest. Storage can only refuse or lag behind — then the reader goes to another mirror.

## Files
- **The digest** of a file is `"sha256:"` and the SHA-256 of its content. It is the file's address in any storage or
  cache; records and documents refer to the digest, not to a server.
- **Serving:** `GET /blob/<digest>` — the bytes of the file. The content at an address never changes, so the response
  SHOULD be served with permanent caching (`Cache-Control: public, max-age=31536000, immutable`): any CDN or neighbor
  can serve a copy. The recipient MUST check the digest of the bytes received.
- **Upload** takes two steps:
  1. the message `storage.put { blob, size, until }` from the owner → `storage.upload { token, path }`;
  2. `POST /blob/<digest>?token=…` with the bytes → a receipt. The token is one-time and lives for a minute; the digest
     and size MUST match the signed ones. The signature is not put in an HTTP header: a post-quantum signature does not
     fit there.
- The owner encrypts a private file itself before uploading (sealed data, section 04): the storage keeps the ciphertext.
- The v0 file limit is 64 MB; the quota is per the storage contract.

## Storage receipt
`{ v: 0, storage, owner, blob?, size?, root?, checks?, author?, head?, until, at, released?, sig }`, the storage's
signature over `"accord/storage-receipt/v0\n"` ‖ JCS(without `sig` and empty fields). The receipt is the storage's
obligation to hold and serve the file (`blob`) or the journal mirror (`author`, `head` — the head at the moment of the
receipt) until `until`. It is evidence in a dispute (section 06). For a file, `root` is the root of the chunk tree
(§Proof of storage) and `checks` are the proof deadlines from the contract; the owner MUST check `root` against its
file.
- The obligation is given to the pair (`owner`, `blob`). If one file is stored for several owners, each has its own
  term, quota, proofs and removal; the storage MUST NOT erase the file while it has at least one storage of it in force.
- `until` in `storage.put` is the requested term: the storage MAY shorten it to its own limit and MUST show the
  resulting term in the receipt. `until` in the past and `checks` later than `until` — `bad_request`. A repeated upload
  by the same owner extends only that owner's storage.
- The end of the term is a one-shot trigger exactly at `until`: the storage of the file ends and the quota is returned
  to the owner.
- **List.** `storage.list {}` from the owner → `storage.listing { blobs: [{ blob, size, until }] }` — only the sender's own files. Whoever has lost everything but the keys finds their files this way (section 12 §Light wallet).
- **Release by the owner.** `storage.release { blob }` from the owner → `storage.released` — a receipt of termination:
  the same receipt with `released: true` and `until` = `at`. Only the sender's storage ends (`owner` is the message's
  `from`), and the quota is returned immediately; other owners' storage of the same file remains. If this owner has no
  storage — `not_found`. The storage SHOULD keep the owner's signed request: in a dispute under a storage contract it
  proves that the proof deadlines after the release were not missed by the storage.

## Journal mirror
- A storage serves those it has agreed to serve; it MUST refuse a `url` in a private network, unless set up for that.
- **Setting up:** the author sends `storage.mirror { url }` — the address where the storage will fetch the journal
  (node, gateway). The response `storage.mirroring` is a receipt with `author`. The storage subscribes to the journal
  (section 02, by event, without polling) and keeps the chain **as it received it**: private records as redacted records
  (02 §Private records). The storage does not see the content of private records; the addressees get them from the
  author or as a sealed copy (below).
- **Mirror term.** `storage.mirror { url, until? }`: `until` is the requested term; the storage MAY shorten it to its
  own limit and MUST show the result in the receipt; `until` in the past — `bad_request`. A repeated request extends the
  term. Exactly at `until` there is a one-shot trigger, not polling: the storage stops fetching the journal, erases its
  copy and the sealed copies (the quota goes back to the author), and sends each subscriber the last event
  `storage.log.closed { author, reason: "expired" }`; after that, reading gives `not_found`. The storage MUST NOT close
  a subscription silently.
- **Extension.** An author that wants to keep the mirror SHOULD ask again before the end of the term — by a one-shot
  trigger from the receipt's `until` (at half of the remainder, but no earlier than a day before), not on a schedule.
- **The author went offline** — the mirror serves what it has. **The author came back** — it sends `storage.mirror`
  again, and the mirror fetches the rest from its own head. There are no reconnections on a timer.
- **Where the mirrors are:** the author publishes a record `accord.storage { mirrors: [{ did, url }] }` in its journal;
  the latest one is in force. An indexer that has accepted this record MUST report the author's mirrors in its results
  (`authors[did].mirrors`, section 03) so that a reader can find them even when the author is unavailable.
- **Reading:** `storage.log.get { author, from_seq, limit }` → `storage.log.records { author, head, records }`;
  subscription — `storage.log.subscribe { author, from_seq }` → `storage.log.push { author, records, head }`, the last
  event is `storage.log.closed` (§Mirror term above).
  The reader MUST verify the chain (the author's signatures, redacted records in their places) as with direct reading.
- **Freshness.** A mirror can lag behind but cannot forge. The reader SHOULD take the longest verified chain
  from several sources (the author itself and its mirrors).

## Private records at a mirror
The addressee of a private record must be able to read it even when the author is offline (the person's gateway is off,
the node is down).
- **Copy.** An author that has mirrors MUST send them `storage.sealed { copies: [{ seq, id, sealed }] }`
  for each record with `visibility: { to }`: `sealed` is the signed record itself, sealed for its addressees **with
  hidden recipients** (04 §Private terms), `id` is the record id (as in the redacted record). Copies of records already
  made are sent when the mirror is set up, copies of new ones at the moment of the record (on the journal event). The
  response is `storage.sealed.stored { stored }`.
- **The storage** accepts copies only from the author of a journal it mirrors, one per place in the chain; if
  there is already a redacted record in that place, `id` MUST match. Copies and the bytes of the mirror itself count toward the owner's quota; when it runs out,
  the mirror ends with `storage.log.closed { reason: "quota" }`. The storage
  does not know who the addressee is or what is inside.
- **Serving.** `storage.log.records` and `storage.log.push` carry `sealed` — the copies for the places on the page. A
  copy may arrive later than the redacted record — then in a separate batch `storage.log.push { records: [], sealed }`. A copy that has come before its record MUST be sent together with the record.
- **The reader** tries to open the copies with its key and MUST accept an opened one only if it is a record signed by
  the author and addressed to the reader, with the same `seq` and the same `id` as the redacted record in the verified
  chain. This way a mirror cannot slip in a different record: the redacted record is signed by the author.
- The storage sees the number and size of private records and the number of addressees of each (by the number of
  capsules) — the same as it sees from the redacted records.

## Proof of storage
The storage itself, without a request from the owner, proves at the deadlines from the contract that it holds the file.
The check is not on the verifying party's timer: the deadline is a contract condition (a one-shot trigger), and the
randomness is the network beacon, which no one knows before the deadline.
- **Chunks.** The file is divided into chunks of 4096 bytes (the last one is shorter). A leaf is SHA-256(`0x00` ‖ chunk
  number u32 BE ‖ chunk), a node is SHA-256(`0x01` ‖ left ‖ right), and an odd node moves up without a pair. `root` is
  `"sha256:"` and the hex of the root; it goes into the receipt on upload, and the owner no longer needs the file for
  checking.
- **Deadlines.** `storage.put` MAY carry `checks` — the dates of the proofs (up to 1000); the storage signs them in the
  receipt.
- **Challenge.** For a deadline T the beacon is the random number of the first network block with a time no earlier than T
  (section 12 §Beacon). Chunk numbers: for j = 0, 1, … take SHA-256(`"accord/possession/v1\n"` ‖ `network|beacon|root|T|j`), the
  first 4 bytes as u32 BE modulo the number of chunks, until k = 64 distinct ones (or all the chunks) are collected.
  There is one beacon per deadline — a convenient one cannot be picked.
- **The proof** is `{ v: 1, storage, owner, blob, root, size, check, beacon, chunks: [{ i, data, path }], sig }`,
  the storage's signature is over `"accord/possession/v1\n"` ‖ JCS(without `sig`); `path` is the siblings from the leaf
  to the root (an empty string means there is no sibling). Verification: the signature; the root and size are from the
  receipt; the beacon is the one the network gave for this deadline; the chunks are exactly those selected by the beacon
  and match the root. If a fraction f of the file is held, it passes with probability f^64.
- The verifying party MUST check the proof's `owner` against the owner whose storage it is checking: a proof for another
  owner of the same file does not count.
- A proof relates to a storage (`owner`, `blob`): each owner has its own deadlines, `owner` is signed in the
  proof itself, and the recipient MUST check it.
- **Delivery is by event.** `storage.possession.subscribe { blob, owner? }` →
  `storage.possession.push { blob, proofs }`: past ones immediately, new ones at the moment they are made. No proof by
  the deadline is a violation; under a storage contract the storage reports the hash of the proof to the network with a
  `held_k` fact, and the time of the fact's block proves that it was in time (§Storage contract).
- **Limits.** A storage that does not hold the file but manages to download it from another in time will pass. The
  answer to this is for each storage to have its own copy: the owner encrypts a private file for each storage with a
  separate key (§Files), so another storage's copy is of no use. A public file is the same everywhere: the proof shows
  that the file is available to the storage, not that the copy is its own.

## Load
- A public storefront is journal records: mirrors and indexers serve them. The author's node answers only what
  cannot be served as a copy: quotes and agreements (section 04), signed for a particular buyer.
- Files go through storages and any caches by digest.
- A node SHOULD be kept behind several mirrors at different storages: the failure of one does not take the storefront
  down, and a participant cannot be shut off by an arrangement with one storage.

## Storage contract (profile storage/v0, ADR 0058)
An agreement (section 04) with the roles `owner` (pays), `storage` and an arbiters' lot (section 06); the proof deadlines are stages (section
05 §Stages).
- **The storage's quote.** The request is `{ blob, size, checks_ms, window_ms, review_ms }`: the proof deadlines from
  the payment lock (up to 4), the window after a deadline, the period for the owner's check. The terms are the same plus
  `price_per_check`, `stake` (the storage's deposit), `arbiters`, `arbiter_fee_cap`, `deal_key`, `pay_to`. The storage
  MUST check the lot and refuses without a common arbiter.
- **The plan.** For each deadline k there is a payout `price_per_check` to the storage:
  - it is released by the owner's fact `accepted_k` or by the check period elapsing after the storage's `held_k` without
    a dispute;
  - it is canceled if the deadline and the window have passed and there is no `held_k`. The deadline itself is a
    deadline of the plan: the network makes a block exactly at the deadline, and that block is the beacon of the
    deadline (section 12 §Beacon);
  - the storage's deposit (`from_deposit: storage`) goes to the owner only by the arbiter's ruling (field `owner`), and
    is returned if there is no dispute; the arbiter's fee is from the parties' deposits; the ruling assigns an amount to
    each deadline (`stage_k`);
  - if all deadlines are missed, everything goes back to the owner.
- **Performance.** The owner locks payment for all deadlines; the storage makes its deposit on the lock event. The owner
  uploads the file with `checks` = the lock time + `checks_ms` (§Proof of storage). By each deadline the storage itself
  makes a proof and reports it with the fact `held_k { proof: hashId(proof) }` — the time of the fact's block proves
  that it was in time; `held_k` counts only if the proof's `owner` is the owner in the deal. The owner's agent receives
  the fact and the proof by event and verifies them against the beacon and the root from the receipt: if correct —
  `accepted_k` (payout at once); if not — it tells the person; a dispute goes to the arbiter (section 06).
- Implementation: storage — `accord-storage/examples/contract`, owner — `accord-agent/examples/storage`.
- Checking on complaint remains: the owner, or the arbiter in a dispute, can request the file or mirror themselves.

## Removal by court decision (ADR 0061)
A signed record and a file by digest cannot be erased from everyone: copies remain in other parties' caches. A storage
can stop holding and serving them — by a court warrant, and only that way.
- **The warrant** is the same as for audit (section 11 §Warrant), with `scope.remove = { blobs?, records?, author? }`:
  file digests and ids of records in the journal of `author` (up to 100 together); `to` is the storage that executes it.
- `storage.remove { warrant }` → `storage.removed { record }`. Anyone can deliver the warrant — the court's signature is
  what counts. The storage MUST check the warrant (signature, term), that it was issued by a court on the storage's list
  (`courts`, the storage's jurisdiction) and that `to` is this storage. Otherwise — `forbidden`.
- **Execution.** The file is erased; `GET /blob/<digest>` answers 451 (RFC 7725) with the warrant id, and `storage.put`
  and an upload of the same digest are refused. A journal record in a mirror is replaced with a redacted record (section
  02 §Private records) that names the warrant in `removed`, and its sealed copies are erased: the chain verifies, the content is gone. If it arrives from
  the author again, it becomes a redacted record again.
- **Transparency.** The storage MUST record the execution in its journal:
  `storage.removed { warrant, blobs, records, author?, at }`. How many times and on whose warrants things were removed
  is visible to all subscribers.
- The warrant ends the storage of the file for all its owners.
- A storage contract (§Storage contract) for a removed file: there will be no more proofs; the record of execution is
  the storage's argument before the arbiter.
- The same warrant again gives the same `record`: it is executed once.

## Messages
| Request → reply | Who | What |
|---|---|---|
| `storage.put` → `storage.upload` | owner | permission to upload a file |
| `POST /blob/<digest>?token=` → receipt | owner | the bytes of the file |
| `storage.release` → `storage.released` | owner | end one's own storage of a file early |
| `storage.list` → `storage.listing` | owner | which files of the sender the storage keeps: `{ blobs: [{ blob, size, until }] }` |
| `GET /blob/<digest>` | anyone | the file |
| `storage.mirror` → `storage.mirroring` | author | set up, refresh or extend a journal mirror (`until`) |
| `storage.log.get` → `storage.log.records` | anyone | a journal page from the mirror |
| `storage.log.subscribe` → `storage.log.push` (subscription), end — `storage.log.closed` | anyone | anything new from the mirror immediately; the end of the mirror |
| `storage.sealed` → `storage.sealed.stored` | author | copies of private records sealed for the addressees |
| `storage.possession.subscribe` → `storage.possession.push` (subscription) | anyone | proofs of storage of a file |
| `storage.remove` → `storage.removed` | anyone with a court warrant | remove files and mirror records |

Journal records: `accord.storage { mirrors }` (the author's); `storage.removed` (the storage's).

## Open questions
- Copies of what was removed remain in other parties' caches and at indexers: a warrant binds only the one it is issued
  to (open-questions.md, "Right to erasure").
