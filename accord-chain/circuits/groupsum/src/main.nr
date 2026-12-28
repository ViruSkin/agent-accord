// The sum of a group (spec 12 §Groups, ADR 0089). The organizer of a group by amount knows the minimum amount and the salt of the hidden
// condition of each admitted contribution (cond = H(min, asset, salt), the lock circuit). The proof shows that these
// deals' conditions are in the currency asset and the sum of their minimum amounts is not below target. The network sees only the hashes of the conditions and
// the target — neither the contributions' amounts nor their sum.
global N: u32 = 32;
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

fn main(min: [u64; N], salt: [Field; N], cond: pub [Field; N], asset: pub Field, target: pub u64) {
    let mut sum: u128 = 0;
    for i in 0..N {
        if cond[i] != 0 {
            assert(hash([min[i] as Field, asset, salt[i]], TAG_COND) == cond[i]);
            sum += min[i] as u128;
        }
    }
    assert(sum >= target as u128);
}
