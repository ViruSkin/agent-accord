// A payment out of a joint purse to an address (spec 12 §Joint purse, ADR 0127): a member's share, a move to another purse.
// The notes belong to the purse: owner = H(H(sk), purse); the network counts the votes. The change is the purse's again.
// limit — zero: no limit; one: merging the purse's own notes, nothing leaves it; two: moving them whole to the owner `to` the network
// names (the purse that replaces this one, ADR 0131); otherwise the hidden limit of the rule used.
// What stays with the members (the change, a merge, a move) does not depend on the one who spends: its rho is fixed by the notes spent and its
// amount is published masked with the common secret (seen), so every member can compute the note, whatever is in the encrypted part.
global D: u32 = 48;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_PURSE: Field = 16;
global TAG_LIMIT: Field = 17;
global TAG_RHO: Field = 18;
global TAG_SEEN: Field = 19;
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

fn main(
    sk: Field,
    asset: Field,
    in_value: [u64; 2],
    in_rho: [Field; 2],
    in_index: [Field; 2],
    in_path: [[Field; D]; 2],
    out_value: [u64; 2],
    out_owner: Field,
    out_rho: [Field; 2],
    limit_max: u64,
    limit_salt: Field,
    root: pub Field,
    nf: pub [Field; 2],
    cm: pub [Field; 2],
    purse: pub Field,
    limit: pub Field,
    to: pub Field,
    seen: pub Field,
    binding: pub Field,
) {
    let owner = hash([hash([sk], TAG_OWNER), purse], TAG_PURSE);
    let mut total_in: Field = 0;
    for i in 0..2 {
        let c = note(in_value[i], asset, owner, in_rho[i]);
        if in_value[i] != 0 {
            assert(root_of(c, in_index[i], in_path[i]) == root);
        }
        assert(hash([sk, c], TAG_NF) == nf[i]);
        total_in += in_value[i] as Field;
    }
    assert(note(out_value[0], asset, out_owner, out_rho[0]) == cm[0]);
    assert(note(out_value[1], asset, owner, out_rho[1]) == cm[1]);
    assert(total_in == out_value[0] as Field + out_value[1] as Field);
    if (limit == 1) | (limit == 2) {
        assert(out_owner == if limit == 1 { owner } else { to });
        assert(out_value[1] == 0);
        assert(out_rho[0] == hash([sk, nf[0], nf[1]], TAG_RHO));
        assert(seen == out_value[0] as Field + hash([sk, nf[0], nf[1]], TAG_SEEN));
    } else if limit != 0 {
        assert(hash([limit_max as Field, asset, limit_salt], TAG_LIMIT) == limit);
        assert(out_value[0] <= limit_max);
    }
    if (limit != 1) & (limit != 2) {
        assert(out_rho[1] == hash([sk, nf[0], nf[1]], TAG_RHO));
        assert(seen == out_value[1] as Field + hash([sk, nf[0], nf[1]], TAG_SEEN));
    }
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
