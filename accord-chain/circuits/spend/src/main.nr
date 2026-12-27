// Трата по доверенности (spec 12 §Трата по доверенности, ADR 0097): получатель строки (знает свой секрет sk) переносит
// из неё до четырёх строк в сделку назначения, как плательщик при переносе строки (ADR 0094). Владелец денег — плательщик
// строки (owner) — не меняется: строки назначения и остаток остаются его, возврат по ним придёт ему, а не тратящему.
// Валюта не меняется, деньги из эскроу не выходят.
global TAG_OWNER: Field = 4;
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

fn main(
    sk: Field,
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
    // исходная строка — наша: мы её получатель; плательщик — owner
    assert(hash([sk], TAG_OWNER) == recipient);
    assert(hash([cap as Field, asset, src_escrow, src_index, recipient, owner, blind], TAG_LINE) == src_line_cm);
    let mut moved: u64 = 0;
    for i in 0..4 {
        assert(hash([line_cap[i] as Field, asset, escrow, line_index[i], line_owner[i], owner, line_blind[i]], TAG_LINE) == line_cm[i]);
        moved += line_cap[i];
    }
    // остаток не отрицателен: перенести больше строки нельзя
    let rem: u64 = cap - moved;
    assert(hash([rem as Field, asset, src_escrow, src_index, recipient, owner, rem_blind], TAG_LINE) == rem_cm);
    assert(moved >= total_min);
    if cond != 0 {
        assert(hash([cond_min as Field, asset, cond_salt], TAG_COND) == cond);
        assert(moved >= cond_min);
    }
    // binding — хеш всей операции (отправитель, вид, тело с зашифрованными записями): доказательство не переставить
    assert(binding == binding);
}
