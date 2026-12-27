// Забрать строку выплаты, облагаемой налогом (spec 12 §Налог в сделке, ADR 0099). Как claim, плюс: налог —
// часть выплаты по ставке валюты строки из таблицы ставок сети (tax_cm — её хеш, открытый вход), уходит казне
// юрисдикции отдельной записью (cm_tax). Валюта, сумма и получатель остаются скрытыми; ставку сеть не подставит
// чужую — таблица в хеше. Валюты нет в таблице — налог ноль. Возврат (mode = 1) налогом не облагается.
global D: u32 = 20;
global TAG_NOTE: Field = 1;
global TAG_NF: Field = 2;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_AMOUNT: Field = 6;
global TAG_TAX: Field = 15;
/// Строк в таблице ставок.
global T: u32 = 8;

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
    // таблица ставок — та, что в сети: (валюта, ставка в базисных пунктах, владелец казны) × T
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
    // binding — хеш всей операции (отправитель, вид, тело с зашифрованными записями): доказательство не переставить
    assert(binding == binding);
}
