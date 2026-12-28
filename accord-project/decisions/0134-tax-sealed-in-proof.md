# 0134. The proof itself seals the tax for the treasury

- Status: accepted
- Date: 2026-12-29
- Extends: [0099](0099-tax-in-deal.md) (tax in the deal), [0132](0132-notes-fixed-by-proof.md) (notes fixed by the proof), [0019](0019-post-quantum-hybrid-keys.md) (hybrid cryptography)

## Context
Tax is withheld as a note for the treasury, made by whoever claims the payout. For a purse and for the sides of a deal, what is needed to spend such a note is computed from a secret both sides share (ADR 0132). The
treasury shares no secret with the claimant: it only has a public key. So the encryption for that key has to be checked too, and the network cannot see inside.

## Decision
1. **The circuit `claimtax` checks the encryption.** The treasury has a public key in the rate table. The proof shows that a one-time secret is encrypted for exactly this key, and that the randomness of the note and the
   mask of its amount come from this secret. A claim that the treasury could not read has no proof.
2. **Hybrid, as everywhere:** the encryption of ML-KEM-1024 (without the compression of the ciphertext, which only makes it shorter) and a Diffie–Hellman on Grumpkin, the curve native to the proof. Both would have to be broken.
   The lattice part is compared in tests with an independent implementation.
3. **Lattice arithmetic is checked as an identity of polynomials** at one point, which depends on a hash of everything in the identity.
4. **A currency without a rate** is sealed for the first treasury of the table with a zero, so it does not differ for the network. That treasury reads a zero and does not learn why.
5. **The treasury's wallet finds its money itself**, on the event and after any time away.

## Consequences
- The claimant can no longer make the tax unreadable, by mistake or on purpose, and the treasury does not ask anybody for anything.
- The treasury learns the amount of the tax and the deal's line, not who paid it: that remains a matter of a warrant.
- Building the proof of a taxable payout takes several seconds on an ordinary computer; checking it is as fast as before.
- `tax.rate` needs the treasury's key; a claim carries 2 KB of sealing instead of a third encrypted note.
- A treasury that moves to a key of a newer set gives the tax authority a new address; what is sealed for the former one still comes.
