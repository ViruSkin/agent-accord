# 0052. Several jurisdictions in one network

- Status: accepted
- Date: 2026-12-05
- Extends: [0023](0023-audit-by-warrant.md) (audit by warrant), [0051](0051-audit-search-by-person.md) (transaction tags)

## Context
There is one network and many states. The issuers of ¤RUB and ¤THB work in the same network; a visitor from Thailand
pays in roubles in Russia. Which country's auditors may open such a transaction? A single common group of auditors would
give any country access to the transactions of another country's citizens.

## Decision
1. **The genesis defines the jurisdictions:** each has its own auditors, its own threshold and the issuer currencies
   under it.
2. **A transaction carries a copy for every jurisdiction it falls under:** that of the transaction's currency and that of
   the wallet owner. Each copy is split into shares for that jurisdiction's auditors only; search tags are per
   jurisdiction too.
3. **Each country opens only what is its own:** auditors disclose shares on warrants from their own court and only for
   copies of their own jurisdiction.
4. **The network requires the copy for the currency's country where it can see the currency** — in transactions with an
   open amount (issue, deposit, withdrawal, redemption). In shielded transfers and escrow the currency is hidden: an
   omission shows up when another country's copy is opened.

## Consequences
- The genesis `audit` format and the copies in a transaction are per jurisdiction; the network's test vectors were
  regenerated.
- A wallet knows its jurisdiction (`wallet.jurisdiction`) from the owner's passport.
- Deferred: a mandatory copy for the currency's country in shielded transfers and escrow (it needs the currency in the
  proof, together with the move to post-quantum proofs); agreements between countries on mutual warrants — that is law.

## Alternatives considered
- **One group of auditors for the network, made up of representatives of all countries.** With a threshold across
  countries, any coalition of countries opens the transactions of a third country's citizens. Rejected.
- **A separate shielded pool for each country.** Strong isolation, but a transfer between countries becomes an exchange
  across the pool boundary, which complicates an ordinary purchase abroad.
