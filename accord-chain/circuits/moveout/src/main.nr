// Скрытый перенос строки (spec 12 §Скрытый перенос, ADR 0095). Факт исходной сделки назвал назначение только хешем
// commit = H(сделка назначения, хеш её плана и ключей, соль) и превратил строку в запись дерева записей:
// лист = H(строка, commit, срок). Плательщик доказывает, что лист
// есть в дереве (не говоря какой) и тратит его меткой H(sk, строка) — повторно не потратить. back = 0 — до срока:
// строки в сделку назначения, остаток — записью себе; back = 1 — после срока: всё записью себе. Исходную сделку сеть
// при этом не видит. Назад себе (back = 1) назначение знать не нужно: escrow и terms — нули.
global D: u32 = 20;
global TAG_NOTE: Field = 1;
global TAG_NODE: Field = 3;
global TAG_OWNER: Field = 4;
global TAG_LINE: Field = 5;
global TAG_COND: Field = 11;
global TAG_MLEAF: Field = 12;
global TAG_MNF: Field = 13;
global TAG_MCOMMIT: Field = 14;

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

fn main(
    sk: Field,
    asset: Field,
    cap: u64,
    src_escrow: Field,
    src_index: Field,
    recipient: Field,
    blind: Field,
    index: Field,
    path: [Field; D],
    line_cap: [u64; 4],
    line_owner: [Field; 4],
    line_blind: [Field; 4],
    cond_min: u64,
    cond_salt: Field,
    rem_rho: Field,
    salt: Field,
    commit: Field,
    root: pub Field,
    nf: pub Field,
    escrow: pub Field,
    terms: pub Field,
    until: pub Field,
    back: pub Field,
    line_cm: pub [Field; 4],
    line_index: pub [Field; 4],
    total_min: pub u64,
    cond: pub Field,
    rem_cm: pub Field,
    binding: pub Field,
) {
    let owner = hash([sk], TAG_OWNER);
    let src = hash([cap as Field, asset, src_escrow, src_index, recipient, owner, blind], TAG_LINE);
    // в сделку — только в ту, что за хешем факта; назад себе — хеш любой (даже без прообраза: подсунутый факт не держит деньги)
    if back == 0 {
        assert(hash([escrow, terms, salt], TAG_MCOMMIT) == commit);
    }
    let leaf = hash([src, commit, until], TAG_MLEAF);
    assert(root_of(leaf, index, path) == root);
    assert(hash([sk, src], TAG_MNF) == nf);
    assert(back * (back - 1) == 0);
    let mut moved: u64 = 0;
    for i in 0..4 {
        assert(hash([line_cap[i] as Field, asset, escrow, line_index[i], line_owner[i], owner, line_blind[i]], TAG_LINE) == line_cm[i]);
        moved += line_cap[i];
    }
    if back == 1 {
        assert(moved == 0);
    }
    let rem: u64 = cap - moved;
    assert(hash([rem as Field, asset, owner, rem_rho], TAG_NOTE) == rem_cm);
    assert(moved >= total_min);
    if cond != 0 {
        assert(hash([cond_min as Field, asset, cond_salt], TAG_COND) == cond);
        assert(moved >= cond_min);
    }
    // binding — хеш всей операции (отправитель, вид, тело с зашифрованными записями): доказательство не переставить
    assert(binding == binding);
}
