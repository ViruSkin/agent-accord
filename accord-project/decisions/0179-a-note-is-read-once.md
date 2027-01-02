# 0179. A note is read once

- Status: accepted
- Date: 2027-01-01

## Context
The network does not say whose a note is: a wallet tries to open each of them. Ours did it for the whole history at every start, and received that history in one message. A million notes would be more than 2 GB and minutes of
work each time. Besides, a participant that had been away for longer than the node remembers events was left with a gap in the tree and could not pay until a restart.

## Decision
1. **A wallet keeps what it has read**: the places of the tree, the nullifiers, its own notes and how far it has looked. A start reads only what is new.
2. **The history comes by pages**, the encrypted notes apart from the tree and only to whoever has not read them yet.
3. After any disconnection the missed notes come whole.
4. A lost or damaged file is not a loss of money: everything is restored from the keys.

## Consequences
- The price of a note is paid once: about 0.3–0.4 ms and 2.3 KB. An ordinary start does not depend on the age of the network.
- On the disk a place takes about 100 bytes, without the encrypted note.
- **This is not the answer for a whole country.** Ten thousand notes a second is more than a phone can download or try. Such a wallet must not follow the whole network at all: it learns of its notes from the other side of the
  deal and asks for the path in the tree in a way that does not show which note it is about. That is a separate piece of work: it also touches the events of deals, which now go to everyone. Done in [ADR 0180](0180-the-light-wallet.md).

## Rejected
- **A short mark on a note** (view tag), which would let a wallet skip most of somebody else's notes. Made with X25519, it lets whoever breaks that later sort everybody's payments by recipient, though the contents stay closed;
  made with ML-KEM, it costs as much as opening the note.
- **A mark from a secret in the address**: everyone who has the address would recognize all payments to it.
- **Giving the search to a server**: it would learn whose the notes are.
