// Shielded transfer: two notes in, two out. ADR 0009 item 18.
// Proves, without revealing the amounts, the owners or which notes are spent:
// - the input notes are in the network's note tree (root root) and belong to the owner of the key sk;
// - nf are their nullifiers (a repeated nullifier = a double spend, the network rejects it);
// - cm are the output notes with the same money: input + pub_in = output + pub_out;
// - if money enters or leaves the pool (pub_in, pub_out), the currency is open: pub_asset.
// A note with amount 0 is a dummy: its path in the tree is not checked.

global D: u32 = 48;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_VIEW: Field = 20;
global TAG_AUTH: Field = 21;
global TAG_ADDRESS: Field = 22;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;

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

/// The owner of ordinary notes and lines (ADR 0133): the key that sees and marks a note spent, the right to spend, the will the money is under (0 — none).
fn address(nk: Field, sk: Field, will: Field) -> Field {
    hash([nk, hash([sk], TAG_AUTH), will], TAG_ADDRESS)
}

fn main(
    sk: Field,
    will: Field,
    asset: Field,
    in_value: [u64; 2],
    in_rho: [Field; 2],
    in_index: [Field; 2],
    in_path: [[Field; D]; 2],
    out_value: [u64; 2],
    out_owner: [Field; 2],
    out_rho: [Field; 2],
    root: pub Field,
    nf: pub [Field; 2],
    cm: pub [Field; 2],
    pub_in: pub u64,
    pub_out: pub u64,
    pub_asset: pub Field,
    binding: pub Field,
) {
    let nk = hash([sk], TAG_VIEW);
    let owner = address(nk, sk, will);
    let mut total_in: Field = pub_in as Field;
    for i in 0..2 {
        let c = note(in_value[i], asset, owner, in_rho[i]);
        if in_value[i] != 0 {
            assert(root_of(c, in_index[i], in_path[i]) == root);
        }
        assert(hash([nk, c], TAG_NF) == nf[i]);
        total_in += in_value[i] as Field;
    }
    let mut total_out: Field = pub_out as Field;
    for j in 0..2 {
        assert(note(out_value[j], asset, out_owner[j], out_rho[j]) == cm[j]);
        total_out += out_value[j] as Field;
    }
    assert(total_in == total_out);
    assert((pub_asset - asset) * (pub_in as Field + pub_out as Field) == 0);
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
