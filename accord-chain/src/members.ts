// The anonymous limit list (spec 12 §Anonymous sender) — a Merkle tree of depth DEPTH with stored nodes.
// Changing a leaf recomputes only its branch: DEPTH hashes, not all the leaves. Nodes are immutable: the new tree
// shares all untouched subtrees with the former one, so a draft block that was not accepted does not harm the former tree.
// The root and paths are the same as by definition (merklePath over all the leaves).
import { hash, hex, unhex, TAG, ZEROS, DEPTH } from './zk.ts';
import type { State } from './state.ts';

type N = { h: bigint; l: N | null; r: N | null };
// an empty subtree of level i is null, its hash is ZEROS[i]
const hOf = (n: N | null, level: number) => (n ? n.h : ZEROS[level]!);
const join = (l: N | null, r: N | null, level: number): N => ({ h: hash([hOf(l, level - 1), hOf(r, level - 1)], TAG.NODE), l, r });

export class MemberTree {
  private constructor(private readonly top: N | null, readonly size: number) {}
  static empty(): MemberTree { return new MemberTree(null, 0); }
  /** Build from all the leaves (once — on startup or on connecting). */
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
  /** A node by level and number; undefined — an empty subtree. */
  at(level: number, i: number): bigint | undefined {
    let n = this.top;
    for (let l = DEPTH; l > level && n; l--) n = Math.floor(i / 2 ** (l - 1 - level)) % 2 ? n.r : n.l;
    return n?.h;
  }
  /** A new tree with the leaf index = leaf; the former one does not change. */
  set(index: number, leaf: bigint): MemberTree {
    if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** DEPTH) throw new Error('the leaf number is outside the tree');
    const put = (n: N | null, level: number): N => {
      if (level === 0) return { h: leaf, l: null, r: null };
      const right = Math.floor(index / 2 ** (level - 1)) % 2;
      return right ? join(n?.l ?? null, put(n?.r ?? null, level - 1), level) : join(put(n?.l ?? null, level - 1), n?.r ?? null, level);
    };
    return new MemberTree(put(this.top, DEPTH), Math.max(this.size, index + 1));
  }
  /** A leaf's path: siblings from bottom to top (like merklePath). */
  path(index: number): { path: bigint[]; root: bigint } {
    const sibs: bigint[] = [];
    let n = this.top;
    for (let level = DEPTH; level > 0; level--) {
      const right = Math.floor(index / 2 ** (level - 1)) % 2;
      sibs.push(hOf(right ? n?.l ?? null : n?.r ?? null, level - 1));
      n = right ? n?.r ?? null : n?.l ?? null;
    }
    return { path: sibs.reverse(), root: this.root };
  }
}

// the network's trees are stored next to the state (not in it: they are derived from the leaves): the list of passports and the roll of people
type Trees = { members?: MemberTree; people?: MemberTree };
export type ListName = keyof Trees;
const trees = new WeakMap<object, Trees>();
/** The tree of a list for a state: the stored one if it matches the leaves and the root, otherwise rebuilt. */
export function memberTreeOf(s: State, m: { leaves: string[]; root: string }, list: ListName = 'members'): MemberTree {
  const t = trees.get(s)?.[list];
  if (t && t.size === m.leaves.length && hex(t.root) === m.root) return t;
  const built = MemberTree.of(m.leaves.map(unhex));
  keepMemberTree(s, built, list);
  return built;
}
export function keepMemberTree(s: State, t: MemberTree, list: ListName = 'members') { trees.set(s, { ...trees.get(s), [list]: t }); }
/** The new state is a copy of s: it takes the trees of s. */
export function inheritMembers(next: State, s: State) { const t = trees.get(s); if (t) trees.set(next, t); }
/** Remember the tree as it is; the returned function puts it back. */
export function savedMembers(s: State): () => void { const t = trees.get(s); return () => { if (t) trees.set(s, t); else trees.delete(s); }; }
