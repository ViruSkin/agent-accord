// An heir's share of the notes left under a will (spec 12 §Will, ADR 0133). The heir knows the viewing key nk of the one who died, not
// the spending one: only this proof takes the money, it names the will, and the network lets it through only when the will has been opened.
// Up to four notes of one currency; each heir takes a share of every note, independently of the others.
// terms — the hash of the heirs: eight pairs (owner, share in basis points) and a salt; the shares make up the whole.
global D: u32 = 20;
global N: u32 = 4;
global H: u32 = 8;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_ADDRESS: Field = 22;
global TAG_WILL: Field = 23;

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
    nk: Field,
    auth: Field,
    asset: Field,
    in_value: [u64; N],
    in_rho: [Field; N],
    in_index: [Field; N],
    in_path: [[Field; D]; N],
    heir_owner: [Field; H],
    heir_bp: [u64; H],
    salt: Field,
    out_rho: Field,
    root: pub Field,
    nf: pub [Field; N],
    will: pub Field,
    terms: pub Field,
    heir: pub u32,
    cm: pub Field,
    binding: pub Field,
) {
    // zero is "no will": such notes have no heirs
    assert(will != 0);
    assert(heir < H);
    let mut flat: [Field; 2 * H + 1] = [0; 2 * H + 1];
    let mut from: u64 = 0;
    let mut upto: u64 = 0;
    let mut whole: u64 = 0;
    for i in 0..H {
        assert(heir_bp[i] <= 10000);
        flat[2 * i] = heir_owner[i];
        flat[2 * i + 1] = heir_bp[i] as Field;
        if i == heir {
            from = whole;
            upto = whole + heir_bp[i];
        }
        whole += heir_bp[i];
    }
    flat[2 * H] = salt;
    assert(whole == 10000);
    assert(hash(flat, TAG_WILL) == terms);
    let owner = hash([nk, auth, will], TAG_ADDRESS);
    let mut total: u64 = 0;
    for i in 0..N {
        let c = note(in_value[i], asset, owner, in_rho[i]);
        if in_value[i] != 0 {
            assert(root_of(c, in_index[i], in_path[i]) == root);
        }
        assert(hash([nk, c], TAG_NF) == nf[i]);
        // the share is cut out of each note by its borders, so that all the shares together are exactly the note
        let a = ((in_value[i] as u128) * (from as u128) / 10000) as u64;
        let b = ((in_value[i] as u128) * (upto as u128) / 10000) as u64;
        total += b - a;
    }
    assert(note(total, asset, heir_owner[heir], out_rho) == cm);
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
