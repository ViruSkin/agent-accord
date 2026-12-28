# 0023. Audit by warrant: a jurisdiction's auditors open transactions together and only by warrant

- Status: accepted as a direction
- Date: 2026-11-27
- Extends: [0009](0009-accord-money-issuers.md), [0010](0010-accord-chain.md), [0019](0019-post-quantum-hybrid-keys.md)

## Context
The network's shielded wallets and escrow hide amounts and people from everyone except the parties. Currencies will be
issued by banks, and passports are checked by verifiers against documents — so the system has been designed for a
jurisdiction from the very beginning. The state must collect taxes and investigate crimes; without that neither a bank
nor a regulator will join such a network, and complete secrecy becomes what it will be taken for — a means of evading
the law.

The opposite extreme is a viewing key held by one agency: then a single official sees everyone's spending, and a leaked
key reveals everything at once. That is worse than today's banks.

## Decision
1. **The auditors are in the genesis of the jurisdiction's network**: for example, a court, the tax office and the
   central bank, with a "two out of three" threshold. Their key sets are there too.
2. **An audit copy in every shielded transaction.** The wallet puts a copy into the transaction: who made the transaction, to
   whom, how much. The copy is encrypted with its own key, the key is split among the auditors by Shamir's scheme, and
   each one's share is under its hybrid key (X25519 + ML-KEM-1024). The network does not accept a transaction without a
   copy. Nobody has a master key: opening one copy means collecting k shares of that very copy.
3. **Only by warrant.** The warrant is signed by a court the auditor trusts: what to open (a deal or transactions), why,
   whom to give the shares to, until what date. An auditor gives its share only on such a warrant and only to whom the
   warrant names.
4. **Every disclosure is a record in the auditor's journal**: on whose warrant, to whom, which transactions. How many
   times and what was opened is visible to everyone.
5. **A false copy is visible.** Whoever opens a copy recomputes the transaction's commitments from its numbers and
   compares them with the network. If they do not match, that is proof of fraud: the transaction is signed, the
   commitments are in the network.
6. **An auditor is a separate kind of participant** (`accord-auditor`), on the node framework: a journal, a passport, a
   server.

Issuing banks, the market and neighbors still see nothing. The state sees only what a court has issued a warrant for.

## Issuers and clearing
Issuers are the jurisdiction's banks; each one's reserve is attested by a verifier. Settlements between issuers of one
currency work as between banks: through the jurisdiction's central bank. There is a center here and it is not hidden —
it is the same central bank as today; the protocol does not replace the state's monetary system but gives it shielded
wallets and programmable escrow.

## Consequences
- Every shielded transaction is larger by the copy: one ML-KEM share per auditor (about 2 KB each). We do not economize on
  size.
- An auditor's key rotation (ADR 0022) does not lose earlier copies: the auditor's previous secrets are kept.
- The threshold protects against one auditor, not against collusion of k of them. That is why the auditors are different
  agencies and disclosures are in the journals.

## Deferred
- An organization's report on its turnover (the tax base) — a proof from closure certificates without disclosing buyers.
- Finding a person's transactions by warrant without opening all the copies.
- Auditors of several jurisdictions in one network; changing the set of auditors without a new network.
- The exchange rate between issuers of one currency and an issuer's bankruptcy.

## Alternatives considered
- A viewing key held by one agency — a single official sees everyone, a single leak reveals everything.
- A common auditors' key split by Shamir's scheme — at every disclosure the master key is assembled somewhere.
- No audit — a network that no bank will join.
- Amounts open to everyone — the main thing is lost: the market and neighbors must not see other people's money.
