// Claim the line of a taxable payout (spec 12 §Tax in deal, ADR 0099). Like claim, plus: the tax is
// a part of the payout at the rate for the line's currency from the network's rate table (tax_cm is its hash, a public input); it goes to the jurisdiction's
// treasury as a separate note (cm_tax). The currency, amount and recipient stay hidden; the network cannot be given
// someone else's rate — the table is in the hash. If the currency is not in the table, the tax is zero. A refund (mode = 1) is not taxed.
global D: u32 = 20;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;
global TAG_RHO: Field = 18;
global TAG_SEEN: Field = 19;
global TAG_TAX: Field = 15;
/// Rows in the rate table.
global T: u32 = 8;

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
    cap: u64,
    asset: Field,
    recipient: Field,
    payer: Field,
    blind: Field,
    src_value: u64,
    src_blind: Field,
    rho_pay: Field,
    rho_rest: Field,
    tax_assets: [Field; T],
    tax_bps: [u64; T],
    tax_owners: [Field; T],
    rho_tax: Field,
    escrow: pub Field,
    index: pub Field,
    line_cm: pub Field,
    mode: pub Field,
    src_cm: pub Field,
    cm_pay: pub Field,
    cm_rest: pub Field,
    tax_cm: pub Field,
    cm_tax: pub Field,
    drawn: pub Field,
    pay_seen: pub Field,
    rest_seen: pub Field,
    binding: pub Field,
) {
    assert(hash([cap as Field, asset, escrow, index, recipient, payer, blind], TAG_LINE) == line_cm);
    assert(mode * (mode - 1) == 0);
    let mut pay: u64 = cap;
    if src_cm != 0 {
        assert(hash([src_value as Field, src_blind], TAG_AMOUNT) == src_cm);
        if src_value < cap {
            pay = src_value;
        }
    }
    if mode == 1 {
        pay = 0;
    }
    let rest: u64 = cap - pay;
    // the rate table is the one on the network: (currency, rate in basis points, treasury owner) × T
    let mut flat: [Field; 3 * T] = [0; 3 * T];
    for j in 0..T {
        flat[3 * j] = tax_assets[j];
        flat[3 * j + 1] = tax_bps[j] as Field;
        flat[3 * j + 2] = tax_owners[j];
    }
    assert(hash(flat, TAG_TAX) == tax_cm);
    let mut bp: u64 = 0;
    let mut treasury: Field = 0;
    for j in 0..T {
        if tax_assets[j] == asset {
            bp = tax_bps[j];
            treasury = tax_owners[j];
        }
    }
    assert(bp <= 10000);
    let tax: u64 = ((pay as u128) * (bp as u128) / 10000) as u64;
    assert(note(pay - tax, asset, recipient, rho_pay) == cm_pay);
    assert(note(tax, asset, treasury, rho_tax) == cm_tax);
    assert(note(rest, asset, payer, rho_rest) == cm_rest);
    // Whoever knows the line may claim it, so the notes are fixed by the line and not by the claimant: each side computes its own from the opening,
    // whatever is in the encrypted part. Only the payout of a role filled by lot keeps a rho of its own (drawn): its key is known to the parties.
    if drawn == 0 {
        assert(rho_pay == hash([blind, line_cm, 1], TAG_RHO));
    }
    assert(rho_rest == hash([blind, line_cm, 2], TAG_RHO));
    assert(pay_seen == (pay - tax) as Field + hash([blind, line_cm, 1], TAG_SEEN));
    assert(rest_seen == rest as Field + hash([blind, line_cm, 2], TAG_SEEN));
    // binding — the hash of the whole operation (sender, type, body with the encrypted notes): the proof cannot be moved elsewhere
    assert(binding == binding);
}
