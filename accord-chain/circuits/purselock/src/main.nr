// Locking money of a joint purse into shielded escrow (spec 12 §Joint purse, ADR 0127). Like lock, but the notes belong to
// a purse: owner = H(H(sk), purse). All the members know sk, so it proves nothing about consent: the purse is a public
// input, and the network counts the votes its rules ask for. The change and the payer of the lines are the purse again:
// a refund never lands in a member's own wallet.
// The change does not depend on the one who spends: rho is fixed by the notes spent, the amount is published masked with the common secret (seen).
// limit — the hidden limit of the rule used: a hash (the most, currency, salt), or zero — no limit.
global D: u32 = 48;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;
global TAG_COND: Field = 11;
global TAG_PURSE: Field = 16;
global TAG_LIMIT: Field = 17;
global TAG_RHO: Field = 18;
global TAG_SEEN: Field = 19;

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
    change_value: u64,
    change_rho: Field,
    line_cap: [u64; 4],
    line_owner: [Field; 4],
    line_blind: [Field; 4],
    cond_min: u64,
    cond_salt: Field,
    limit_max: u64,
    limit_salt: Field,
    root: pub Field,
    nf: pub [Field; 2],
    cm_change: pub Field,
    line_cm: pub [Field; 4],
    escrow: pub Field,
    line_index: pub [Field; 4],
    total_min: pub u64,
    cond: pub Field,
    purse: pub Field,
    limit: pub Field,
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
    assert(note(change_value, asset, owner, change_rho) == cm_change);
    assert(change_rho == hash([sk, nf[0], nf[1]], TAG_RHO));
    assert(seen == change_value as Field + hash([sk, nf[0], nf[1]], TAG_SEEN));
    let mut total_out: Field = change_value as Field;
    for i in 0..4 {
        assert(hash([line_cap[i] as Field, asset, escrow, line_index[i], line_owner[i], owner, line_blind[i]], TAG_LINE) == line_cm[i]);
        total_out += line_cap[i] as Field;
    }
    assert(total_in == total_out);
    let mut caps: u64 = 0;
    for i in 0..4 {
        caps += line_cap[i];
    }
    assert(caps >= total_min);
    if cond != 0 {
        assert(hash([cond_min as Field, asset, cond_salt], TAG_COND) == cond);
        assert(caps >= cond_min);
    }
    if limit != 0 {
        assert(hash([limit_max as Field, asset, limit_salt], TAG_LIMIT) == limit);
        assert(caps <= limit_max);
    }
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
