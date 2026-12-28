# 0066. Unlinkable payment for search: a one-time identity and a one-time wallet

- Status: accepted
- Date: 2026-12-08
- Extends: [0055](0055-search-subscription.md), [0009](0009-accord-money-issuers.md)

## Context
A search pass is issued for a one-time key (ADR 0055), but the payment itself gave the person away. The quote request
and the offer were signed with the person's did, which also stood in the payer role. The payment address and the opening
of the escrow line contained the person's shielded address, and that address contains their did. The indexer linked the
period's searches to the person, and passes for different periods to each other. The open question proposed a blind
signature on the pass. There are no post-quantum blind signatures of an acceptable kind.

## Decision
1. **The deal is run by a one-time identity** — the pass key `holder`. The quote request, the offer and the payer role
   come from it. The indexer does not require the payer's passport: the money is locked in the network until the pass is
   issued, and that is enough.
2. **A one-time wallet** (section 12 §Shielded wallets) on the same key. Money gets into it by a shielded transfer from
   the main wallet; the network does not show from whom. The payer in the escrow line is the one-time address.
3. **The transaction limit** goes by the owner's passport, anonymously. The proof is built by the main wallet and the
   per-minute counter is shared, so a one-time wallet gives no extra transactions.
4. **Audit does not lose the person.** In the copy for the auditors (section 11), `by` is the owner's did, and the
   person search tag is theirs too. With a warrant the auditors find this payment as well.
5. The remainder and refunds arrive in the one-time wallet and are transferred to the owner.

## Consequences
- The indexer sees one pass and its searches, but not the person and not their other passes. No blind signature is
  needed: unlinkability comes from one-time keys and shielded wallets, all on the same post-quantum signatures.
- The price: every purchase takes an extra shielded transfer and its own connection to a network node.
- The technique is general: one can pay this way in any deal where the payer does not need to be recognised. It gives
  nothing to a buyer with delivery, since the shop knows the address anyway.
- The network address and timing are left to the agent (relays are outside the protocol).

## Alternatives considered
- **A blind signature on the pass** — post-quantum schemes are large and immature; besides, the payment would have to be
  hidden anyway.
- **A pass in exchange for a zero-knowledge proof of "I have paid"** — a new circuit for what one-time keys already
  provide. Rejected.
- **Paying from the main wallet but with a one-time deal key** — the opening of the line still has the address with the
  did. Rejected.
