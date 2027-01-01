# 0178. The parameters of the proofs are in the repository

- Status: accepted
- Date: 2027-01-01

## Context
The proofs need common parameters: points made in the Aztec Ignition ceremony. Whoever could replace them with their own could prove anything and create money. The proof library downloaded them on the first run, about 50 MB, from
somebody else's servers. It compares them with hashes of its own, but without that server nothing worked: neither the tests nor the first run, and the error did not say why. An outside reader ran into exactly this.

## Decision
1. **`accord-chain/srs/`** holds what our largest circuit needs: 2¹⁷ points (4 MB) and τ·G₂ (128 bytes). Nothing is downloaded.
2. **Our own check before use**: SHA-256 of both files at every start of the proof engine. A wrong file is an error that says what to do.
3. **`bun run check-srs`** proves by pairings that the points are the powers of one secret. The files were compared with both servers of Aztec, and they are the same.

## Consequences
- Tests, the first run and the demonstration do not depend on somebody else's server. Less memory: a quarter of the points.
- A circuit larger than 2¹⁷ rows needs a longer file.
- Loading takes about a second per process.

## Rejected
- **A mirror of our own**: one more server to keep and to trust.
- **The uncompressed points**: twice the size to save a second.
