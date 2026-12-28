// Spending by power of attorney (spec 12 §Spending by power of attorney, ADR 0097): the line's recipient (who knows their secret sk) moves
// up to four lines out of it into the destination deal, as a payer does in a line move (ADR 0094). The owner of the money, the line's
// payer (owner), does not change: the destination lines and the remainder stay theirs, a refund on them comes to them, not to the spender.
// The currency does not change, the money does not leave escrow.
global TAG_VIEW: Field = 20;
global TAG_AUTH: Field = 21;
global TAG_ADDRESS: Field = 22;
global TAG_LINE: Field = 5;
global TAG_COND: Field = 11;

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

/// The owner of ordinary notes and lines (ADR 0133): the key that sees and marks a note spent, the right to spend, the will the money is under (0 — none).
fn address(nk: Field, sk: Field, will: Field) -> Field {
    hash([nk, hash([sk], TAG_AUTH), will], TAG_ADDRESS)
}

fn main(
    sk: Field,
    will: Field,
    owner: Field,
    asset: Field,
    cap: u64,
    recipient: Field,
    blind: Field,
    rem_blind: Field,
    line_cap: [u64; 4],
    line_owner: [Field; 4],
    line_blind: [Field; 4],
    cond_min: u64,
    cond_salt: Field,
    src_escrow: pub Field,
    src_index: pub Field,
    src_line_cm: pub Field,
    rem_cm: pub Field,
    escrow: pub Field,
    line_cm: pub [Field; 4],
    line_index: pub [Field; 4],
    total_min: pub u64,
    cond: pub Field,
    binding: pub Field,
) {
    // the source line is ours: we are its recipient; the payer is owner
    assert(address(hash([sk], TAG_VIEW), sk, will) == recipient);
    assert(hash([cap as Field, asset, src_escrow, src_index, recipient, owner, blind], TAG_LINE) == src_line_cm);
    let mut moved: u64 = 0;
    for i in 0..4 {
        assert(hash([line_cap[i] as Field, asset, escrow, line_index[i], line_owner[i], owner, line_blind[i]], TAG_LINE) == line_cm[i]);
        moved += line_cap[i];
    }
    // the remainder is not negative: no more than the line can be moved
    let rem: u64 = cap - moved;
    assert(hash([rem as Field, asset, src_escrow, src_index, recipient, owner, rem_blind], TAG_LINE) == rem_cm);
    assert(moved >= total_min);
    if cond != 0 {
        assert(hash([cond_min as Field, asset, cond_salt], TAG_COND) == cond);
        assert(moved >= cond_min);
    }
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
