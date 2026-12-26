// Закрытый перевод: две записи на входе, две на выходе. ADR 0009 п. 18.
// Доказывает, не раскрывая сумм, владельцев и того, какие записи потрачены:
// - входные записи есть в дереве записей сети (корень root) и принадлежат владельцу ключа sk;
// - nf — их метки траты (повтор метки = двойная трата, сеть его отвергает);
// - cm — выходные записи с теми же деньгами: вход + pub_in = выход + pub_out;
// - если деньги входят в пул или выходят из него (pub_in, pub_out), валюта открыта: pub_asset.
// Запись с суммой 0 — пустышка: её путь в дереве не проверяется.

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
    sk: Field,
    asset: Field,
    in_value: [u64; 2],
    in_rho: [Field; 2],
    in_index: [Field; 2],
    in_path: [[Field; D]; 2],
    out_value: [u64; 2],
    out_owner: [Field; 2],
    out_rho: [Field; 2],
    root: pub Field,
    nf: pub [Field; 2],
    cm: pub [Field; 2],
    pub_in: pub u64,
    pub_out: pub u64,
    pub_asset: pub Field,
    binding: pub Field,
) {
    let owner = hash([sk], TAG_OWNER);
    let mut total_in: Field = pub_in as Field;
    for i in 0..2 {
        let c = note(in_value[i], asset, owner, in_rho[i]);
        if in_value[i] != 0 {
            assert(root_of(c, in_index[i], in_path[i]) == root);
        }
        assert(hash([sk, c], TAG_NF) == nf[i]);
        total_in += in_value[i] as Field;
    }
    let mut total_out: Field = pub_out as Field;
    for j in 0..2 {
        assert(note(out_value[j], asset, out_owner[j], out_rho[j]) == cm[j]);
        total_out += out_value[j] as Field;
    }
    assert(total_in == total_out);
    assert((pub_asset - asset) * (pub_in as Field + pub_out as Field) == 0);
    // binding — к чему привязано доказательство (получатель вывода, эмитент гашения); входит в проверку как открытое значение
    assert(binding == binding);
}
