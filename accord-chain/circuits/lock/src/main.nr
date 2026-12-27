// Блокировка в закрытое эскроу. ADR 0009 п. 21.
// Плательщик (или сторона, вносящая залог) тратит до двух своих записей и создаёт: сдачу себе
// и до четырёх строк выплат. line_index — номер выплаты плана для каждой строки; total_min —
// открытая нижняя граница суммы строк (для условия «залог не меньше»).
// Строка — хеш (сумма, валюта, сделка, номер, владелец-получатель, владелец-плательщик, случайное).
// Владелец-плательщик в строке — ключ того, кто блокирует: остаток и возврат идут только ему.
// Сеть видит хеши строк, но не суммы и не получателей.
// cond — скрытое условие залога (ADR 0087): хеш (наименьшая сумма, валюта, соль). Не ноль — доказательство
// показывает, что строки в этой валюте и их сумма не меньше этой суммы; сеть видит только хеш.
global D: u32 = 20;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;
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
    let owner = hash([sk], TAG_OWNER);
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
    // binding — хеш всей операции (отправитель, вид, тело с зашифрованными записями): доказательство не переставить
    assert(binding == binding);
}
