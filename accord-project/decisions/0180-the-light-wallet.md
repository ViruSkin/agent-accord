# 0180. The light wallet

- Status: accepted
- Date: 2027-01-02

## Context
A wallet that follows the whole network (ADR 0179) cannot serve a country from a phone: every note and every deal goes to everyone. But a wallet that asks only for its own tells the node what is its own.

## Decision
1. **Whoever makes a note tells its owner** where it is and what is in it, sealed, through the channel the two have anyway. The light wallet does not try to open other people's notes.
2. **The path in a tree comes by whole chunks** of 65 536 leaves. The wallet downloads a chunk, finds its note there and checks the result against a root proven by the validators' signatures. The node learns the chunk, not the note. The same
   goes for the list of passports and the roll of people.
3. **Events of deals come by groups**: a group is the beginning of the hash of a deal's id. The wallet subscribes to the groups of its deals and gets everything that happens in them. The number of groups grows with the network, so
   that a group stays about as busy.
4. When the wallet asks for the proof of its deal, it asks for seven others with it, the same ones every time. It may send its transactions through another node than the one it listens to.
5. **An encrypted copy in a storage** after every change. The key comes from the owner's secret key: whoever keeps the keys finds the copy by asking the storage for its files. If the copy is lost too, the wallet reads the whole history once.
6. The full wallet stays: for shops, services and whoever wants to ask nobody. The network does not know which one it deals with; circuits and blocks do not change.

## Consequences
- A chunk is 2 MB. A chunk that is full never changes: its part of the path is kept and not asked for again.
- The phone does not rebuild the chunk: 65 536 hashes take seconds. It takes 256 ready nodes and computes about 500 hashes; a wrong node leads to a root that nobody has signed.
- If the payer has not told, the money is not lost, but it is not seen until a full read. An undelivered message waits for the recipient for 90 days.
- Two devices with one wallet have to tell each other what they have spent. Until they do, the second one learns it from a refusal.
- **What the node still sees:** the chunk, the groups, the did that has subscribed, and the operations sent through it. In a small network there is one group and few chunks: the light wallet then hides as well as the full one, and saves less.
- **What is still sent to everybody:** rotations of keys, documents, ballots, changes of the council and of joint purses. It is far less than notes and deals, but it also grows with the country.
- An heir, and a treasury that collects taxes, cannot be told by anyone: they read the whole history.
- The copy holds the wallet and the joint purses, not the agreements and not the journal: the journal has its mirrors (section 13).

## Rejected
- **Asking for one path** — the node learns which note is about to be spent, and links it to the payment a second later.
- **Private retrieval by cryptography** (PIR) — the server would work through the whole tree for every payment.
- **Chunks chosen at random besides ours** — our own one repeats from request to request, the others do not, and that gives it away. The companions of a deal are therefore permanent.
