// The operation limit by passport without revealing the sender. ADR 0009 item 18.
// A participant with a passport adds the leaf H(H(secret), quota) to the network's list once: quota is the limit from
// the passport, H(secret) is shown on enrollment. After that every operation carries a proof:
// - the participant's leaf is in the list tree (root);
// - nf = H(secret, epoch, k) is the tag of the k-th operation in this minute, k < quota.
// The network rejects a repeated tag: no more than quota operations per minute pass, and who sent them is not visible.
// msg — the hash of the operation itself: the proof cannot be moved to someone else's operation.
global D: u32 = 48;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;
global TAG_SECRET: Field = 7;
global TAG_MEMBER: Field = 8;
global TAG_RATE: Field = 9;

/// Hash: a sponge on the Poseidon2 permutation (width 4: 3 data fields + a purpose tag).
fn hash<let N: u32>(xs: [Field; N], tag: Field) -> Field {
    let mut s = [0, 0, 0, tag];
    for j in 0..N {
        s[j % 3] += xs[j];
        if (j % 3 == 2) | (j == N - 1) {
            s = std::hash::poseidon2_permutation(s);
        }
    }
    s[0]
}

fn root_of(leaf: Field, index: Field, path: [Field; D]) -> Field {
    let bits: [bool; D] = index.to_le_bits();
    let mut cur = leaf;
    for i in 0..D {
        let (l, r) = if bits[i] { (path[i], cur) } else { (cur, path[i]) };
        cur = hash([l, r], TAG_NODE);
    }
    cur
}

fn note(value: u64, asset: Field, owner: Field, rho: Field) -> Field {
    hash([value as Field, asset, owner, rho], TAG_NOTE)
}

fn main(
    secret: Field,
    quota: u64,
    k: u64,
    index: Field,
    path: [Field; D],
    root: pub Field,
    epoch: pub Field,
    nf: pub Field,
    msg: pub Field,
) {
    assert(k < quota);
    let leaf = hash([hash([secret], TAG_SECRET), quota as Field], TAG_MEMBER);
    assert(root_of(leaf, index, path) == root);
    assert(hash([secret, epoch, k as Field], TAG_RATE) == nf);
    assert(msg == msg);
}
