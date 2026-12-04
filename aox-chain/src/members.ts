// Список анонимного лимита (spec 12 §Анонимный лимит) — дерево Меркла глубины DEPTH с хранением узлов.
// Изменение листа пересчитывает только его ветвь: DEPTH хешей, а не все листья. Узлы неизменяемы: новое дерево
// делит с прежним все нетронутые поддеревья, поэтому черновой блок, который не приняли, прежнему дереву не вредит.
// Корень и пути — те же, что по определению (merklePath по всем листьям).
import { hash, hex, unhex, TAG, ZEROS, DEPTH } from './zk.ts';
import type { State } from './state.ts';

type N = { h: bigint; l: N | null; r: N | null };
// пустое поддерево уровня i — null, его хеш ZEROS[i]
const hOf = (n: N | null, level: number) => (n ? n.h : ZEROS[level]!);
const join = (l: N | null, r: N | null, level: number): N => ({ h: hash([hOf(l, level - 1), hOf(r, level - 1)], TAG.NODE), l, r });

export class MemberTree {
  private constructor(private readonly top: N | null, readonly size: number) {}
  static empty(): MemberTree { return new MemberTree(null, 0); }
  /** Построить по всем листьям (один раз — при запуске или подключении). */
  static of(leaves: (bigint | undefined)[]): MemberTree {
    const build = (lo: number, level: number): N | null => {
      if (lo >= leaves.length) return null;
      if (level === 0) return { h: leaves[lo] ?? 0n, l: null, r: null };
      const half = 2 ** (level - 1);
      return join(build(lo, level - 1), build(lo + half, level - 1), level);
    };
    return new MemberTree(build(0, DEPTH), leaves.length);
  }
  get root(): bigint { return hOf(this.top, DEPTH); }
  /** Новое дерево с листом index = leaf; прежнее не меняется. */
  set(index: number, leaf: bigint): MemberTree {
    if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** DEPTH) throw new Error('номер листа вне дерева');
    const put = (n: N | null, level: number): N => {
      if (level === 0) return { h: leaf, l: null, r: null };
      const right = (index >> (level - 1)) & 1;
      return right ? join(n?.l ?? null, put(n?.r ?? null, level - 1), level) : join(put(n?.l ?? null, level - 1), n?.r ?? null, level);
    };
    return new MemberTree(put(this.top, DEPTH), Math.max(this.size, index + 1));
  }
  /** Путь листа: соседи снизу вверх (как merklePath). */
  path(index: number): { path: bigint[]; root: bigint } {
    const sibs: bigint[] = [];
    let n = this.top;
    for (let level = DEPTH; level > 0; level--) {
      const right = (index >> (level - 1)) & 1;
      sibs.push(hOf(right ? n?.l ?? null : n?.r ?? null, level - 1));
      n = right ? n?.r ?? null : n?.l ?? null;
    }
    return { path: sibs.reverse(), root: this.root };
  }
}

// дерево сети хранится рядом с состоянием (не в нём: оно выводится из листьев)
const trees = new WeakMap<object, MemberTree>();
/** Дерево списка для состояния: хранимое, если сходится с листьями и корнем, иначе — построенное заново. */
export function memberTreeOf(s: State, m: State['members']): MemberTree {
  const t = trees.get(s);
  if (t && t.size === m.leaves.length && hex(t.root) === m.root) return t;
  const built = MemberTree.of(m.leaves.map(unhex));
  trees.set(s, built);
  return built;
}
export function keepMemberTree(s: State, t: MemberTree) { trees.set(s, t); }
/** Новое состояние — копия s: берёт дерево s. */
export function inheritMembers(next: State, s: State) { const t = trees.get(s); if (t) trees.set(next, t); }
