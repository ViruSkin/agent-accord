# 11. Audit by warrant

ADR 0023. Implementation: core — `accord-core/src/audit.ts`, network — `accord-chain` (`audited`, `/audit`,
`src/audit.ts`), auditors — `accord-auditor`, scenario — `accord-e2e/test/audit.test.ts`.

## Purpose
Shielded wallets and escrow (spec 05) hide amounts and people from the network, indexers and other participants. The
state of a jurisdiction needs something else: to collect taxes and investigate crimes. This section describes how the
auditors of a jurisdiction can open **specific** transactions — together and by warrant — without gaining access to all
of them at once.

## Auditors
The network's genesis MAY define auditors by jurisdiction: `audit: { jurisdictions: [{ code, members: [{ did, name,
keyset, url?, tax?, court? }], k, currencies }] }`; `court: true` is a court: its revocation of a document of this
jurisdiction counts like a signer's (section 09 §Revocation, ADR 0160); `tax: true` is a tax authority: it sets the rates of tax in deal (section 12
§Tax in deal). Example: jurisdiction `RU` — a court, a tax authority, a central bank, `k = 2`, currency ¤RUB;
jurisdiction `TH` — its own court and tax authority, ¤THB. The auditors' key sets are in the genesis so that a wallet
can encrypt to them without requests.

## Jurisdictions
- **Whose copies.** A transaction carries a copy and a tag for each jurisdiction it is subject to: the jurisdiction of
  the transaction's currency (`currencies` — the issuer currencies under it) and the wallet owner's own jurisdiction (by
  their passport), if it is different. `body.audit = { code: copy }`, `body.audit_tag = { code: tag }` — with the same
  codes; each jurisdiction's copy is in shares only for its own auditors, with its own threshold.
- **Each country opens only its own.** A jurisdiction's auditors disclose shares only on warrants from those they
  themselves trust (their own court), and only for copies of their own jurisdiction. Another country's copy cannot be
  opened with their shares.
- **What the network checks.** The structure of each copy and tag, that the codes are from the genesis, that there is at
  least one copy. For transactions with an open amount (`shield.mint`, `shield.deposit`, `shield.withdraw`,
  `shield.redeem`) the currency is visible: the network MUST require a copy for the jurisdiction of that currency. For a
  shielded transfer and escrow transactions the currency is hidden: a missing copy for the currency's country becomes
  visible when another country's copy is opened (it contains the currency and the author). The network does not know the
  author's own jurisdiction (the author is not named).
- Issuers from different countries in one network are each under their own jurisdiction; currency exchange is ordinary
  deals between people and organizations.

If auditors are defined, every shielded transaction (`shield.mint`, `shield.deposit`, `shield.transfer`,
`shield.withdraw`, `shield.redeem`, `shield.escrow.open`, `shield.escrow.deposit`, `shield.escrow.claim`) MUST carry
`audit` — **audit copies**. The network MUST NOT accept a transaction without copies or with an invalid structure. The
network stores the copy together with the transaction's open commitments (`cms`) and the deal (`escrow`) and serves
copies to anyone: `GET /audit?escrow=…` or `?tx=…`; `GET /audit` without parameters — the jurisdictions, auditors and
thresholds; `GET /audit/tags?from=&to=` — the tags of the copies.

## Audit copy
`{ v: 1, alg: "shamir-gf256+x25519-mlkem1024+aes256gcm", k, shares, nonce, ct }`:
- the content (JCS) is encrypted with AES-256-GCM with a key `K` (32 bytes, distinct for each copy), AAD
  `accord/audit/v2\n` ‖ context. **The context** is the string hashId(`{ "cms": [...] }`), where `cms` is the list of commitments of the
  transaction the copy belongs to, in the order of §The content: a copy moved to another transaction does not open;
- `K` is split by Shamir over GF(256) (polynomial 0x11b) into `n` shares, `x` = 1…n in the order of the jurisdiction's
  auditors, any `k` of which recover `K`;
- share `i` goes to auditor `i`: `{ to, x, h, epk, kct, nonce, ct }`, the key is by hybrid agreement (spec 01, info
  `audit-share`), the share is AES-256-GCM with the same AAD. `h` = SHA-256(`accord/audit-share/v2\n` ‖ context ‖ `\n` ‖ x ‖ `\n` ‖
  share), base64url: a wrong share is recognized at once, and whose it is. Whoever opens the copy MUST set such shares aside
  and use the others.

There is no master key. To open one copy means to collect `k` shares of that very copy; the shares of one copy do not
open others.

**The content** (`AuditPayload`) is who made the transaction (`by`, the did of the wallet owner — not named in the network) and the numbers from which its
commitments are computed. Hashes are `0x` + 64 hexadecimal digits, amounts are integers. A note is `{ to, owner, value, rho }`, a line is
`{ to, owner, cap, index, blind }` (`to` — did, `owner` — section 12, `index` — the payout number). Every content has `v: 0`, `kind`, `by`, `currency`, and:

| `kind` | Other fields | `cms`, in this order |
|---|---|---|
| `pool` | `pub_in`, `pub_out`, `outs: [note]` | the notes |
| `lock` | `owner` (of the paying side), `escrow`, `change: { value, rho }`, `lines: [line]` | the change, the lines without the empty slots |
| `claim` | `escrow`, `pay: note`, `rest: note`, for a taxable payout `tax: note`, `tax_terms` (section 12 §Tax in deal) | `pay`, `rest`, `tax`, the hash of `tax_terms` |
| `move`, `spend` | `owner`, `escrow`, `from: { escrow, cm }`, `rem: line`, `lines` | the remainder (a line of the source deal), the lines |
| `moveout` | `owner`, `escrow` (`null` — taken back), `from: { escrow, cm }`, `change`, `lines` | the change, the lines |

**Checking a copy.** The network does not see the content. Whoever opened a copy MUST recompute the commitments from its
numbers and check them against `cms` in the network: if they do not match, the copy is false. **All** commitments of the
transaction are checked, by number and in order (for a lock — the change and the real lines, without the proof's empty
slots); a copy missing an output or a line is false, as is a `lock`/`claim` copy about a different deal. The transaction
is signed and the commitments are in the network, so a false copy is provable.

## Warrant
`{ v: 0, id, issuer, to, scope, reason, issued_at, expires_at, sig }`, signed over `accord/warrant/v0\n` ‖ JCS(without
`sig`):
- `issuer` — who issued it (a court); each auditor decides for itself whom to trust to issue warrants;
- `to` — whom to give the shares to (for example, a tax authority);
- `scope` — `escrow` (all transactions of a deal), `txs` (up to 100 transactions), `person` (§Search by person) or
  `remove` — remove files and records at a storage (section 13 §Removal by court decision; `to` is the storage), or
  `order` — an order to the addressee `to`: `{ action, object, for?, data? }` — an action on an object in favor of
  participant `for`; the meaning of the action is set by the addressee's sphere (for example, foreclosure in a title
  registry, ADR 0083);
- `reason` — the grounds.

## Disclosure
`audit.disclose { warrant }` → `audit.shares { shares: [{ tx, share }], record }`. The auditor MUST:
- check the warrant (signature, term) and that it was issued by someone the auditor trusts;
- give the shares only to the one named in the warrant (`to` = the envelope's sender), sealed for them (spec 04);
- accept only the scopes `escrow`, `txs` and `person` here, and give shares only of the copies the warrant covers;
- record the disclosure in its journal: `audit.disclosed { warrant, issuer, to, txs, at }`. How many times and on whose
  warrants copies were opened is visible to all subscribers of the auditor's journal.

## Search by person
Finding one person's transactions without opening other people's copies.
- **Tag key.** Auditor `i` issues the person their tag key `h_i = HMAC(s, "accord/audit-tag/v0\n" ‖ did)`, where
  `s = SHA-256("accord/audit-tag-secret/v0\n" ‖ secret of the auditor's key set)`: `audit.tagkey { set }` →
  `audit.tagkey { sealed }` with `{ key }`, only to that person (the did is that of the envelope signature), sealed for them.
  `set` is the number of the auditor's key set (section 01 §Key rotation): the number of its rotations the network has recorded.
  The auditor's address is `url` in the genesis (`audit.members`).
- **Audit tag.** Every transaction that carries an audit copy MUST carry `body.audit_tag = { r, t[], g[] }`: `r` is
  16 random bytes; for each set `S` of `k` auditors (in ascending order of their numbers in the genesis) the set key is
  `T_S = SHA-256("accord/audit-tag-set/v0\n" ‖ h_i, i ∈ S)` and `t_S = HMAC(T_S, r)`, the first 16 bytes; `g[i]` is the number
  of auditor `i`'s key set that `h_i` belongs to. The network checks the structure and stores the tag with the copy.
- **Rotation of an auditor's keys (ADR 0120).** An auditor MUST announce a rotation to the network (`keys.rotate`). From then on a
  wallet MUST take a new tag key and seal copies for the auditor's present set, which comes in the signature of its answer. The
  network MUST refuse with `stale_tag` a `g[i]` greater than the number of recorded rotations, and a smaller one if 10 minutes have
  passed since the block with the rotation that replaced this set. The auditor MUST keep the secrets of its former sets: under a
  warrant they open copies made earlier.
- **Who sees what.** One person's tags are random — an outsider and the network cannot link them. One auditor knows only
  its own `h_i` — it cannot assemble a set. The person knows their own keys — that reveals nothing about others.
- **A search warrant** is `scope: { person: did }`. The auditor gives the one named in the warrant this person's tag
  keys of all its key sets, `tagkey` = sealed `{ keys }` in order of set numbers, and records the search in its journal: the warrant, to whom, `search: true` — **without the did of the
  person searched for** (everyone can see the journal). Having received the keys of `k` auditors, that party assembles
  `T_S` and checks the tags of the copies for the period (`/audit/tags?from=&to=`). The result is transaction ids; not a
  single copy has been opened. Opening what was found takes a separate `txs` warrant.
- **False tag.** The network cannot check that a tag is correct. An opened copy names the author (`by`): the auditors
  check their tag — a false tag is provable, like a false copy. A proof of the tag's correctness in the transaction
  comes together with the network's post-quantum proofs (open-questions).

## Turnover report
A payee (usually an organization) reports its own revenue itself, without a warrant and without disclosing its buyers.
`{ v: 0, chain, org, owner, currency, from, to, total, items: [{ escrow, line, value, rho }], at, sig }`, signed by
`org` over `accord/turnover/v0\n` ‖ JCS(without `sig`). `owner` is the owner of the organization's shielded wallet;
`[from, to)` is the period in network time.
- Each item is a payout from a shielded deal: in the network, line `line` of escrow `escrow` has the payout note `pay`
  recorded (section 12 §Shielded escrow). The organization knows the amount and randomness of this note — the note came
  to it.
- The tax authority MUST check, by a proof of the leaf `["pescrow", escrow]` under a decision by a quorum of validators:
  the line was claimed as a payout (`mode = 0`) in this period; `pay = H([value, asset, owner, rho], NOTE)`; the line is
  not repeated; `total` is the sum of the items.
- The payout note does not contain the payer: buyers do not appear in the report. The tax authority sees what the
  network sees about the deal (the plan without amounts, the one-time role keys, the facts) and the amount of the payout
  to the organization.
- The report does not prove completeness: underpayment is found by a spot check on a warrant — the copy of the lock
  names the payee of each line. The organization is liable for an incomplete report under the law of the jurisdiction.

## What this section does not provide
- **Search without a warrant.** A person's transactions can be found only on a search warrant and only with the keys of
  `k` auditors (§Search by person). For a report on one's own turnover see §Turnover report.
- **Timeliness.** An auditor that has not received a warrant opens nothing; the threshold protects against one auditor,
  but not against collusion of `k` auditors. The protection against collusion is the disclosure journals and having
  different agencies among the auditors.
