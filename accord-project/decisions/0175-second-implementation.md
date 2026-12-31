# 0175. A second implementation in another language

- Status: accepted
- Date: 2026-12-31

## Context
The specification, the reference code and the checker (ADR 0174) came from the same hands. What the specification forgot to say, the code knew, and nobody noticed. A standard that can be implemented only by
looking into our code is not a standard.

## Decision
1. **`accord-python`**: a participant in Python written from the specification and the test vectors, without looking into the reference code. It is a shop that sells for pickup on the network and takes its
   money. Only the prover of zero-knowledge proofs is shared: it is somebody else's library, and its circuits are published.
2. **Every place where the author had to guess is a defect of the specification**, not of the author. There were 19; they are corrected in the text of the specification, not in the implementation.
3. **Where words are not enough, there is a vector**: sealed data, a root signature, the contents of audit copies, the plans of `commerce/v1`.
4. **Terms are compared as data.** The first run showed that our participants compared plans and addresses as text, so an honest offer with another order of fields could be refused. Now they compare the
   canonical form (spec 04 §Comparing terms).
5. The page of a journal fits into the size of a message, and the reader goes by `head`, not by the length of the page (spec 02).

## Consequences
- A change of the format that is not in the specification shows up: the Python tests stop passing.
- The implementation is small on purpose: no delivery, arbiters, tax or returns. It is a check of the standard and an example for a developer, not a second framework.

## Rejected
- Generating the second implementation from the first one: it would carry the same silent assumptions.
- A full framework in every language: it is for those who need it; the specification is what we answer for.
