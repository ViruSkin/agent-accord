// Hidden move of a line (spec 12 §Hidden move, ADR 0095). A fact of the source deal has named the destination only by the hash
// commit = H(destination deal, hash of its plan and keys, salt) and turned the line into a leaf of the note tree:
// leaf = H(line, commit, deadline). The payer proves that the leaf
// is in the tree (without saying which one) and spends it with the nullifier H(sk, line) — it cannot be spent again. back = 0 — before the deadline:
// lines into the destination deal, the remainder is a note to oneself; back = 1 — after the deadline: everything is a note to oneself. The network does not
// see the source deal. For taking back (back = 1) the destination need not be known: escrow and terms are zeros.
global D: u32 = 48;
global TAG_NOTE: Field = 1;
global TAG_NODE: Field = 3;
global TAG_VIEW: Field = 20;
global TAG_AUTH: Field = 21;
global TAG_ADDRESS: Field = 22;
global TAG_LINE: Field = 5;
global TAG_COND: Field = 11;
global TAG_MLEAF: Field = 12;
global TAG_MNF: Field = 13;
global TAG_MCOMMIT: Field = 14;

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

/// The owner of ordinary notes and lines (ADR 0133): the key that sees and marks a note spent, the right to spend, the will the money is under (0 — none).
fn address(nk: Field, sk: Field, will: Field) -> Field {
    hash([nk, hash([sk], TAG_AUTH), will], TAG_ADDRESS)
}

fn main(
    sk: Field,
    will: Field,
    asset: Field,
    cap: u64,
    src_escrow: Field,
    src_index: Field,
    recipient: Field,
    blind: Field,
    index: Field,
    path: [Field; D],
    line_cap: [u64; 4],
    line_owner: [Field; 4],
    line_blind: [Field; 4],
    cond_min: u64,
    cond_salt: Field,
    rem_rho: Field,
    salt: Field,
    commit: Field,
    root: pub Field,
    nf: pub Field,
    escrow: pub Field,
    terms: pub Field,
    until: pub Field,
    back: pub Field,
    line_cm: pub [Field; 4],
    line_index: pub [Field; 4],
    total_min: pub u64,
    cond: pub Field,
    rem_cm: pub Field,
    binding: pub Field,
) {
    let nk = hash([sk], TAG_VIEW);
    let owner = address(nk, sk, will);
    let src = hash([cap as Field, asset, src_escrow, src_index, recipient, owner, blind], TAG_LINE);
    // into a deal — only the one behind the fact's hash; back to oneself — any hash (even without a preimage: a bogus fact does not hold the money)
    if back == 0 {
        assert(hash([escrow, terms, salt], TAG_MCOMMIT) == commit);
    }
    let leaf = hash([src, commit, until], TAG_MLEAF);
    assert(root_of(leaf, index, path) == root);
    assert(hash([sk, src], TAG_MNF) == nf);
    assert(back * (back - 1) == 0);
    let mut moved: u64 = 0;
    for i in 0..4 {
        assert(hash([line_cap[i] as Field, asset, escrow, line_index[i], line_owner[i], owner, line_blind[i]], TAG_LINE) == line_cm[i]);
        moved += line_cap[i];
    }
    if back == 1 {
        assert(moved == 0);
    }
    let rem: u64 = cap - moved;
    assert(hash([rem as Field, asset, owner, rem_rho], TAG_NOTE) == rem_cm);
    assert(moved >= total_min);
    if cond != 0 {
        assert(hash([cond_min as Field, asset, cond_salt], TAG_COND) == cond);
        assert(moved >= cond_min);
    }
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
