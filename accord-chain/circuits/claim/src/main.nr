// Забрать строку закрытого эскроу. ADR 0009 п. 21: «забирает тот, кому положено».
// mode = 0 — выплата: получателю сумма строки или, если в факте указана сумма (src_cm — её хеш),
//            меньшее из двух; остаток — плательщику.
// mode = 1 — возврат: всё плательщику.
// Кому идут деньги, зашито в строке при блокировке — подменить получателя нельзя.
global D: u32 = 20;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;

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
    cap: u64,
    asset: Field,
    recipient: Field,
    payer: Field,
    blind: Field,
    src_value: u64,
    src_blind: Field,
    rho_pay: Field,
    rho_rest: Field,
    escrow: pub Field,
    index: pub Field,
    line_cm: pub Field,
    mode: pub Field,
    src_cm: pub Field,
    cm_pay: pub Field,
    cm_rest: pub Field,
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
    assert(note(pay, asset, recipient, rho_pay) == cm_pay);
    assert(note(rest, asset, payer, rho_rest) == cm_rest);
    // binding — хеш всей операции (отправитель, вид, тело с зашифрованными записями): доказательство не переставить
    assert(binding == binding);
}
