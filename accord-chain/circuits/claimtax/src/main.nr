// Claim the line of a taxable payout (spec 12 §Tax in deal, ADR 0099). Like claim, plus: the tax is
// a part of the payout at the rate for the line's currency from the network's rate table (tax_cm is its hash, a public input); it goes to the jurisdiction's
// treasury as a separate note (cm_tax). The currency, amount and recipient stay hidden; the network cannot be given
// someone else's rate — the table is in the hash. If the currency is not in the table, the tax is zero. A refund (mode = 1) is not taxed.
// The tax note is sealed for the treasury here, in the proof (ADR 0134): the encryption of ML-KEM-1024 without compression plus a
// Diffie–Hellman on the embedded curve. The note's randomness and the mask of the amount come from what is sealed, so the treasury always finds its note.
use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul, multi_scalar_mul};

global D: u32 = 48;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;
global TAG_RHO: Field = 18;
global TAG_SEEN: Field = 19;
global TAG_TAX: Field = 15;
global TAG_TAXKEY: Field = 25;
global TAG_TAXCT: Field = 26;
global TAG_TAXARG: Field = 27;
global TAG_TAXSEAL: Field = 28;
global TAG_TAXNOTE: Field = 29;
/// ML-KEM-1024: the degree, the rank, the modulus, the value of a message bit.
global N: u32 = 256;
global K: u32 = 4;
global Q: Field = 3329;
global HALF: Field = 1665;
/// Rows in the rate table: a currency each; kinds of tax in a row; parts of a payout with kinds of their own.
global T: u32 = 8;
global R: u32 = 8;
global P: u32 = 4;
global TAG_TAXTERMS: Field = 30;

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

global TWO: Field = 2;

/// Numbers of B bits, P in a field element. They are range-checked here: otherwise different numbers could give the same element.
fn pack<let M: u32, let W: u32, let P: u32, let B: u32>(xs: [Field; M]) -> [Field; W] {
    let mut out = [0; W];
    let shift = TWO.pow_32(B as Field);
    for w in 0..W {
        let mut v = 0;
        for k in 0..P {
            let i = w * P + (P - 1 - k);
            if i < M {
                xs[i].assert_max_bit_size::<B>();
                v = v * shift + xs[i];
            }
        }
        out[w] = v;
    }
    out
}

/// The polynomial number `at` of the list at the point x.
fn eval<let M: u32>(ps: [Field; M], at: u32, x: Field) -> Field {
    let mut v = 0;
    for k in 0..N {
        v = v * x + ps[at * N + N - 1 - k];
    }
    v
}

/// What the sealing says to the treasury. `ct` is the encryption of `msg` under the key: checked as an identity of polynomials at a point that
/// depends on everything in it. u_i = Σ_j M_ij·r_j + e_i, v = Σ_j t_j·r_j + e_4 + 1665·msg modulo (x^256 + 1, 3329).
fn seal(
    key: [Field; (K + K * K) * N],
    key_cm: Field,
    peer: EmbeddedCurvePoint,
    msg: [bool; N],
    small: [Field; (2 * K + 1) * N],
    quot: [Field; (K + 1) * N],
    high: [Field; (K + 1) * N],
    ct: [Field; (K + 1) * N],
    esk_lo: Field,
    esk_hi: Field,
    line_cm: Field,
    tax_ct: Field,
) -> Field {
    // a point other than zero: the scalar is below the order of the curve
    esk_lo.assert_max_bit_size::<128>();
    esk_hi.assert_max_bit_size::<125>();
    assert(esk_lo + esk_hi != 0);
    let scalar = EmbeddedCurveScalar::new(esk_lo, esk_hi);
    let epk = fixed_base_scalar_mul(scalar);
    let shared = multi_scalar_mul([peer], [scalar]);

    let packed_ct: [Field; 61] = pack::<_, 61, 21, 12>(ct);
    let mut c = [0; 63];
    for i in 0..61 {
        c[i] = packed_ct[i];
    }
    c[61] = epk.x;
    c[62] = epk.y;
    assert(hash(c, TAG_TAXCT) == tax_ct);

    let mut lo = 0;
    let mut hi = 0;
    for k in 0..128 {
        lo = lo * 2 + msg[127 - k] as Field;
        hi = hi * 2 + msg[255 - k] as Field;
    }

    // the noise is −2…2, the quotients are below 2^12, the upper halves of the products below 2^23 in absolute value
    let mut small_up = small;
    for i in 0..(2 * K + 1) * N {
        let x = small[i] + 2;
        small_up[i] = x;
        assert(x * (x - 1) * (x - 2) * (x - 3) * (x - 4) == 0);
    }
    let mut quot_up = quot;
    let mut high_up = high;
    for i in 0..(K + 1) * N {
        quot_up[i] = quot[i] + 4096;
        high_up[i] = high[i] + 8388608;
    }
    let a: [Field; 28] = pack::<_, 28, 84, 3>(small_up);
    let b: [Field; 68] = pack::<_, 68, 19, 13>(quot_up);
    let d: [Field; 128] = pack::<_, 128, 10, 24>(high_up);
    let mut arg = [0; 228];
    arg[0] = tax_ct;
    arg[1] = key_cm;
    arg[2] = lo;
    arg[3] = hi;
    for i in 0..28 {
        arg[4 + i] = a[i];
    }
    for i in 0..68 {
        arg[32 + i] = b[i];
    }
    for i in 0..128 {
        arg[100 + i] = d[i];
    }
    let x = hash(arg, TAG_TAXARG);

    let mut fold = x;
    for _ in 0..8 {
        fold = fold * fold;
    }
    let mut r = [0; K];
    for j in 0..K {
        r[j] = eval(small, j, x);
    }
    let mut message = 0;
    for k in 0..N {
        message = message * x + msg[N - 1 - k] as Field;
    }
    for i in 0..K + 1 {
        let row = if i < K { K + i * K } else { 0 };
        let mut sum = eval(small, K + i, x) - eval(ct, i, x) - Q * eval(quot, i, x) - (fold + 1) * eval(high, i, x);
        for j in 0..K {
            sum += eval(key, row + j, x) * r[j];
        }
        if i == K {
            sum += HALF * message;
        }
        assert(sum == 0);
    }
    hash([lo, hi, shared.x, shared.y, line_cm, tax_ct], TAG_TAXSEAL)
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
    tax_kinds: [[Field; R]; T],
    tax_bps: [[u64; R]; T],
    tax_owners: [Field; T],
    tax_keys: [Field; T],
    part_kinds: [Field; P],
    part_shares: [u64; P],
    part_salt: Field,
    key: [Field; (K + K * K) * N],
    key_x: Field,
    key_y: Field,
    msg: [bool; N],
    small: [Field; (2 * K + 1) * N],
    quot: [Field; (K + 1) * N],
    high: [Field; (K + 1) * N],
    ct: [Field; (K + 1) * N],
    esk_lo: Field,
    esk_hi: Field,
    escrow: pub Field,
    index: pub Field,
    line_cm: pub Field,
    mode: pub Field,
    src_cm: pub Field,
    cm_pay: pub Field,
    cm_rest: pub Field,
    tax_cm: pub Field,
    tax_terms: pub Field,
    cm_tax: pub Field,
    tax_ct: pub Field,
    tax_seen: pub Field,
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
    // the rate table is the one on the network: (currency, treasury owner, treasury key, (kind, rate in basis points) × R) × T
    let mut flat: [Field; (3 + 2 * R) * T] = [0; (3 + 2 * R) * T];
    for j in 0..T {
        let at = j * (3 + 2 * R);
        flat[at] = tax_assets[j];
        flat[at + 1] = tax_owners[j];
        flat[at + 2] = tax_keys[j];
        for k in 0..R {
            flat[at + 3 + 2 * k] = tax_kinds[j][k];
            flat[at + 4 + 2 * k] = tax_bps[j][k] as Field;
        }
    }
    assert(hash(flat, TAG_TAX) == tax_cm);
    let mut kinds: [Field; R] = [0; R];
    let mut bps: [u64; R] = [0; R];
    let mut treasury: Field = 0;
    // a currency without a rate: sealed for the first treasury, so that nobody sees the difference; it reads a zero
    let mut sealed_for: Field = tax_keys[0];
    for j in 0..T {
        if tax_assets[j] == asset {
            kinds = tax_kinds[j];
            bps = tax_bps[j];
            treasury = tax_owners[j];
            sealed_for = tax_keys[j];
        }
    }
    // what the payout is for: up to P parts of different kinds, as the sides have agreed (tax_terms is in the plan). A refund needs none of it.
    let mut terms: [Field; 2 * P + 1] = [0; 2 * P + 1];
    for i in 0..P {
        terms[2 * i] = part_kinds[i];
        terms[2 * i + 1] = part_shares[i] as Field;
    }
    terms[2 * P] = part_salt;
    assert((mode == 1) | (hash(terms, TAG_TAXTERMS) == tax_terms));
    let mut total: u64 = 0;
    for i in 0..P {
        total += part_shares[i];
    }
    assert(total != 0);
    // the payout is cut by the borders of the shares, so the parts together are exactly the payout. A kind that is not in the table is taxed at the first rate.
    let mut tax: u64 = 0;
    let mut sum: u64 = 0;
    let mut from: u64 = 0;
    for i in 0..P {
        sum += part_shares[i];
        let to = ((pay as u128) * (sum as u128) / (total as u128)) as u64;
        let mut bp = bps[0];
        for k in 0..R {
            if (kinds[k] == part_kinds[i]) & (part_kinds[i] != 0) {
                bp = bps[k];
            }
        }
        assert(bp <= 10000);
        tax += (((to - from) as u128) * (bp as u128) / 10000) as u64;
        from = to;
    }
    assert(note(pay - tax, asset, recipient, rho_pay) == cm_pay);
    let packed_key: [Field; 244] = pack::<_, 244, 21, 12>(key);
    let mut k = [0; 246];
    for i in 0..244 {
        k[i] = packed_key[i];
    }
    k[244] = key_x;
    k[245] = key_y;
    let key_cm = hash(k, TAG_TAXKEY);
    // while there are no rates at all there is nobody to seal for
    assert((key_cm == sealed_for) | (sealed_for == 0));
    let secret = seal(key, key_cm, EmbeddedCurvePoint::new(key_x, key_y), msg, small, quot, high, ct, esk_lo, esk_hi, line_cm, tax_ct);
    assert(note(tax, asset, treasury, hash([secret, 1], TAG_TAXNOTE)) == cm_tax);
    assert(tax_seen == tax as Field + hash([secret, 2], TAG_TAXNOTE));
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
