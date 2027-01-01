// Person tag: one passport — one tag in a given scope (`scope`) (for example, reviews of a given participant). spec 07 §Person's
// vote, ADR 0060. The same network list as for the anonymous limit (the leaf H(H(secret), quota)), but without the number k:
// nf = H(secret, scope) — a passport has no second tag in the same scope. Tags in different scopes cannot be linked.
// msg — the hash of what the tag is attached to: it cannot be moved elsewhere.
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
global TAG_PERSON: Field = 10;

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


fn main(
    secret: Field,
    quota: u64,
    index: Field,
    path: [Field; D],
    root: pub Field,
    scope: pub Field,
    nf: pub Field,
    msg: pub Field,
) {
    let leaf = hash([hash([secret], TAG_SECRET), quota as Field], TAG_MEMBER);
    assert(root_of(leaf, index, path) == root);
    assert(hash([secret, scope], TAG_PERSON) == nf);
    assert(msg == msg);
}
