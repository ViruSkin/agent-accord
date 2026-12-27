// Сумма группы (spec 12 §Группы, ADR 0089). Организатор группы по сумме знает наименьшую сумму и соль скрытого
// условия каждого допущенного взноса (cond = H(min, asset, salt), схема lock). Доказательство показывает: у этих
// сделок условия — в валюте asset, и сумма их наименьших сумм не меньше target. Сеть видит только хеши условий и
// цель — ни сумм взносов, ни их суммы.
global N: u32 = 32;
global TAG_COND: Field = 11;

/// Хеш: губка на перестановке Poseidon2 (ширина 4: 3 поля данных + метка назначения).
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
