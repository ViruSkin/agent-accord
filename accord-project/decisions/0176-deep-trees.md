# 0176. Trees that do not fill up

- Status: accepted
- Date: 2027-01-01

## Context
The note tree had depth 20: about a million notes for the whole life of the network. A transfer makes two notes, spent ones do not free their place, and when the tree is full the network refuses every transfer
and every deal. The same depth limited the list of passports and the roll of people to a million entries. An outside reader pointed it out; there was no plan for that day.

## Decision
1. **Every tree of the network has depth 48**: 2.8·10¹⁴ leaves. Ten billion notes a day would fill it in about 77 years.
2. One depth for all the trees: the path is checked by the same code in every circuit.
3. Numbers of leaves are larger than 32 bits. Implementations MUST NOT use 32-bit arithmetic on them.

## Consequences
- The price is small. The transfer, lock, hidden move and purse circuits grow from 8192 to 16384 rows; a transfer is proven in about 1.5 s instead of 1.25 s on a desktop, a proof has the same size. Adding a leaf
  costs 48 hashes instead of 20 (about 4 ms instead of 2).
- The circuits, the roots and the test vectors change; an old network cannot be continued.
- The depth does not answer how much a wallet has to read and how much a node has to keep.

## Rejected
- **A new tree when the old one is full.** A proof would name the tree of the note, and so about when the money came; two notes of different trees in one payment would need two roots. The circuits would save a
  quarter of a second and the payer would lose privacy.
- **Depth 32.** Four billion notes: a large country would use them up in days.
