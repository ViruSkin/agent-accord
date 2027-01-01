// Locking into shielded escrow. ADR 0009 item 21.
// The payer (or a party making a deposit) spends up to two of its notes and creates change for itself
// and up to four payout lines. line_index is the plan's payout number for each line; total_min is
// the open lower bound of the sum of the lines (for the condition "the deposit is at least").
// A line is a hash (amount, currency, deal, number, receiving owner, paying owner, randomness).
// The paying owner in a line is the key of whoever locks: the remainder and refund go only to them.
// The network sees the line hashes, but neither the amounts nor the recipients.
// cond — the hidden deposit condition (ADR 0087): a hash (minimum amount, currency, salt). If non-zero, the proof
// shows that the lines are in this currency and their sum is not below this amount; the network sees only the hash.
global D: u32 = 48;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_VIEW: Field = 20;
global TAG_AUTH: Field = 21;
global TAG_ADDRESS: Field = 22;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;
global TAG_COND: Field = 11;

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
    change_value: u64,
    change_rho: Field,
    line_cap: [u64; 4],
    line_owner: [Field; 4],
    line_blind: [Field; 4],
    cond_min: u64,
    cond_salt: Field,
    root: pub Field,
    nf: pub [Field; 2],
    cm_change: pub Field,
    line_cm: pub [Field; 4],
    escrow: pub Field,
    line_index: pub [Field; 4],
    total_min: pub u64,
    cond: pub Field,
    binding: pub Field,
) {
    let nk = hash([sk], TAG_VIEW);
    let owner = address(nk, sk, will);
    let mut total_in: Field = 0;
    for i in 0..2 {
        let c = note(in_value[i], asset, owner, in_rho[i]);
        if in_value[i] != 0 {
            assert(root_of(c, in_index[i], in_path[i]) == root);
        }
        assert(hash([nk, c], TAG_NF) == nf[i]);
        total_in += in_value[i] as Field;
    }
    assert(note(change_value, asset, owner, change_rho) == cm_change);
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
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
