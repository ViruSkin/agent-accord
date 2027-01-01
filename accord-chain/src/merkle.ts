// The state root of the Accord network — a sparse Merkle tree (spec 12 §State root).
// The state is laid out into "key → value" leaves with normative keys; a leaf's path is the bits of the key's SHA-256.
// The tree is compressed: a subtree with one leaf is the leaf itself. The root does not depend on how an implementation stores the state.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, concat, utf8, toHex, fromHex, type Json, type HashId } from 'accord-core';
import { validatorsOf, type State } from './state.ts';

export type StateKey = (string | number)[];
export interface StateLeaf { k: StateKey; v: Json }

const LEAF = utf8('accord/state-leaf/v1\n'), NODE = utf8('accord/state-node/v1\n');
const ZERO = new Uint8Array(32);
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
export const leafHash = (l: StateLeaf): Uint8Array => sha256(concat(LEAF, canonicalBytes({ k: l.k, v: l.v } as unknown as Json)));
export const keyPath = (k: StateKey): Uint8Array => sha256(canonicalBytes(k as unknown as Json));
const node = (l: Uint8Array, r: Uint8Array) => (eq(l, ZERO) && eq(r, ZERO) ? ZERO : sha256(concat(NODE, l, r)));
const bit = (p: Uint8Array, i: number) => (p[i >> 3]! >> (7 - (i & 7))) & 1;

interface Item { path: Uint8Array; hash: Uint8Array; leaf: StateLeaf }
/** The root by definition: recomputed over all the leaves (to check the stored tree). */
function rootOf(items: Item[], depth: number): Uint8Array {
  if (items.length === 0) return ZERO;
  if (items.length === 1) return items[0]!.hash;
  if (depth >= 256) throw new Error('two leaves with one path');
  const l: Item[] = [], r: Item[] = [];
  for (const it of items) (bit(it.path, depth) ? r : l).push(it);
  return node(rootOf(l, depth + 1), rootOf(r, depth + 1));
}
const items = (s: State): Item[] => stateLeaves(s).map(leaf => ({ path: keyPath(leaf.k), hash: leafHash(leaf), leaf }));

/** The state fields that are laid out into leaves. A new field without a rule is an error: the root must not miss it. */
const FIELDS = ['chain', 'audit', 'audits', 'ledger', 'height', 'time', 'last', 'params', 'accreditors', 'council', 'decisions', 'accreditations', 'passports', 'revoked', 'buckets',
  'seen', 'balances', 'issuers', 'reserves', 'redemptions', 'escrows', 'stakes', 'equivocations', 'pescrows', 'members', 'enrolled', 'rate', 'uses', 'holdings', 'doc_revoked', 'pool',
  'ticket_trees', 'ticket_leaves', 'ticket_roots', 'ticketed', 'successions', 'key_rotations', 'groups', 'hidden_lines', 'tax', 'ballots', 'circles', 'posted', 'purses', 'motions', 'random', 'turns', 'wills', 'will_notes', 'people', 'persons', 'roll_gone'];

/**
 * Leaf containers (spec 12 §State root, the table): where in the state the values are and under what kind of key.
 * depth 1 — the key [kind, a]; depth 2 — [kind, a, b]. value — the leaf's value (for tag lists — true).
 */
interface Container { path: string[]; kind: string; depth: 1 | 2; array?: true; flag?: true }
const MAP1: [string, string][] = [['accreditations', 'accreditation'], ['decisions', 'decision'], ['passports', 'passport'], ['revoked', 'revoked'], ['buckets', 'bucket'], ['seen', 'seen'],
  ['redemptions', 'redemption'], ['escrows', 'escrow'], ['stakes', 'stake'], ['equivocations', 'equivocation'], ['pescrows', 'pescrow'], ['audits', 'audit_copy'],
  ['enrolled', 'enrolled'], ['uses', 'use'], ['holdings', 'holding'], ['ticket_trees', 'ticket_tree'], ['ticketed', 'ticketed'], ['successions', 'succession'], ['key_rotations', 'key_rotation'], ['groups', 'group'], ['hidden_lines', 'hidden_line'], ['ballots', 'ballot'], ['circles', 'circle'], ['turns', 'turn'], ['purses', 'purse'], ['motions', 'motion'], ['wills', 'will'], ['will_notes', 'will_note'], ['persons', 'person'], ['roll_gone', 'voter_gone']];
const MAP2: [string, string][] = [['balances', 'balance'], ['issuers', 'issuer'], ['reserves', 'reserve'], ['rate', 'rate'], ['doc_revoked', 'doc_revoked'], ['ticket_leaves', 'ticket'], ['ticket_roots', 'ticket_root'], ['posted', 'posted']];
const CONTAINERS: Container[] = [
  ...MAP1.map(([f, kind]) => ({ path: [f], kind, depth: 1 as const })),
  ...MAP2.map(([f, kind]) => ({ path: [f], kind, depth: 2 as const })),
  { path: ['members', 'leaves'], kind: 'member', depth: 1, array: true },
  { path: ['people', 'leaves'], kind: 'voter', depth: 1, array: true },
  { path: ['pool', 'roots'], kind: 'pool_root', depth: 1, flag: true },
  { path: ['pool', 'nullifiers'], kind: 'nullifier', depth: 1, flag: true },
];
const at = (s: unknown, path: string[]): Record<string, unknown> | undefined => {
  let x = s as Record<string, unknown> | undefined;
  for (const p of path) x = x?.[p] as Record<string, unknown> | undefined;
  return x;
};
const keyOf = (c: Container, a: string): string | number => (c.array ? Number(a) : a);
/** A container's leaves: all or only those under the key a. */
function containerLeaves(s: State, c: Container, a?: string): StateLeaf[] {
  const m = at(s, c.path);
  if (!m) return [];
  const out: StateLeaf[] = [];
  const one = (k: string) => {
    if (!Object.hasOwn(m, k) || (c.array && !(Number(k) < (m as unknown as unknown[]).length))) return;
    const v = m[k];
    if (c.depth === 1) out.push({ k: [c.kind, keyOf(c, k)], v: (c.flag ? true : v) as Json });
    else for (const [b, vv] of Object.entries((v ?? {}) as Record<string, unknown>)) out.push({ k: [c.kind, k, b], v: vv as Json });
  };
  if (a !== undefined) one(a); else for (const k of Object.keys(m)) if (!(c.array && k === 'length')) one(k);
  return out;
}
/** Single leaves: always recomputed, there are few of them. last is not part of the root: it is the id of the block that holds the root. */
const singles = (s: State): StateLeaf[] => [
  { k: ['config'], v: { chain: s.chain, ledger: s.ledger, params: s.params, audit: s.audit ?? null } as unknown as Json },
  { k: ['council'], v: { accreditors: s.accreditors, ...s.council } },
  // the validators too: whoever trusts the present ones learns of the next ones by a proof
  { k: ['head'], v: { height: s.height, time: s.time, validators: validatorsOf(s) } },
  { k: ['random'], v: s.random },
  { k: ['members'], v: { root: s.members.root, roots: Object.keys(s.members.roots).sort() } },
  { k: ['pool'], v: { size: s.pool.size, frontier: s.pool.frontier, root: s.pool.root, supply: s.pool.supply } as unknown as Json },
  // the roll of people (ADR 0163): while nobody is on it there is no leaf
  ...(s.people ? [{ k: ['people'], v: { root: s.people.root, roots: Object.keys(s.people.roots).sort(), size: s.people.leaves.length, n: s.people.n } }] : []),
  // tax rates (ADR 0099): one leaf; while there are no rates there is no leaf
  ...(s.tax ? [{ k: ['tax'], v: s.tax.rates as unknown as Json }] : []),
];
const checkFields = (s: State) => { for (const f of Object.keys(s)) if (!FIELDS.includes(f)) throw new Error(`the state field ${f} is not part of the root: a rule in spec 12 is needed`); };

/** State leaves (spec 12 §State root, the table). */
export function stateLeaves(s: State): StateLeaf[] {
  checkFields(s);
  return [...singles(s), ...CONTAINERS.flatMap(c => containerLeaves(s, c))];
}

// ---------- a tree with stored nodes: only the changed branches are recomputed ----------
// Nodes are immutable: a new state shares all untouched subtrees with its parent, and a draft block that was not accepted
// does not harm the parent. The root is the same as by definition (rootOf) — ACCORD_ROOT_CHECK checks this.

type TNode = { leaf: StateLeaf; path: Uint8Array; hash: Uint8Array; l?: undefined; r?: undefined } | { leaf?: undefined; l: TNode | null; r: TNode | null; hash: Uint8Array };
const hOf = (n: TNode | null) => (n ? n.hash : ZERO);
/** A node of two subtrees; a subtree with one leaf is the leaf itself. */
function branch(l: TNode | null, r: TNode | null): TNode | null {
  if (!l && !r) return null;
  if (!r && l?.leaf) return l;
  if (!l && r?.leaf) return r;
  return { l, r, hash: node(hOf(l), hOf(r)) };
}
function insert(n: TNode | null, d: number, it: Item): TNode | null {
  if (!n) return { leaf: it.leaf, path: it.path, hash: it.hash };
  if (n.leaf) {
    if (eq(n.path, it.path)) return eq(n.hash, it.hash) ? n : { leaf: it.leaf, path: it.path, hash: it.hash };
    if (d >= 256) throw new Error('two leaves with one path');
    // split two leaves: the common prefix is a chain of nodes with an empty second side
    const one: TNode = { leaf: it.leaf, path: it.path, hash: it.hash };
    const split = (dd: number): TNode => {
      const a = bit(n.path, dd), b = bit(it.path, dd);
      if (a !== b) return branch(a ? one : n, a ? n : one)!;
      const sub = split(dd + 1);
      return branch(a ? null : sub, a ? sub : null)!;
    };
    return split(d);
  }
  if (bit(it.path, d)) { const r = insert(n.r, d + 1, it); return r === n.r ? n : branch(n.l, r); }
  const l = insert(n.l, d + 1, it); return l === n.l ? n : branch(l, n.r);
}
function remove(n: TNode | null, d: number, path: Uint8Array): TNode | null {
  if (!n) return null;
  if (n.leaf) return eq(n.path, path) ? null : n;
  if (bit(path, d)) { const r = remove(n.r, d + 1, path); return r === n.r ? n : branch(n.l, r); }
  const l = remove(n.l, d + 1, path); return l === n.l ? n : branch(l, n.r);
}
function build(items: Item[], d: number): TNode | null {
  if (items.length === 0) return null;
  if (items.length === 1) { const it = items[0]!; return { leaf: it.leaf, path: it.path, hash: it.hash }; }
  if (d >= 256) throw new Error('two leaves with one path');
  const l: Item[] = [], r: Item[] = [];
  for (const it of items) (bit(it.path, d) ? r : l).push(it);
  return branch(build(l, d + 1), build(r, d + 1));
}
const item = (leaf: StateLeaf): Item => ({ path: keyPath(leaf.k), hash: leafHash(leaf), leaf });

/** What has changed in a container since the last recomputation: the key a or the whole container; before — the leaves as they were before the first write. */
interface Dirty { c: number; a?: string; before: StateKey[] }
interface Tree { root: TNode | null; dirty: Map<string, Dirty> }
const trees = new WeakMap<object, Tree>();

function flush(s: State, t: Tree) {
  let root = t.root;
  for (const d of t.dirty.values()) {
    const c = CONTAINERS[d.c]!;
    const now = containerLeaves(s, c, d.a);
    const keep = new Set(now.map(l => JSON.stringify(l.k)));
    const gone = d.a === undefined || c.depth === 2 ? d.before : [[c.kind, keyOf(c, d.a)]];
    for (const k of gone) if (!keep.has(JSON.stringify(k))) root = remove(root, 0, keyPath(k));
    for (const l of now) root = insert(root, 0, item(l));
  }
  t.dirty.clear();
  for (const l of singles(s)) root = insert(root, 0, item(l));
  t.root = root;
}
/** The state tree: the stored one (with the changes recomputed) or rebuilt. */
function treeOf(s: State): Tree {
  checkFields(s);
  let t = trees.get(s);
  if (!t) { t = { root: build(stateLeaves(s).map(item), 0), dirty: new Map() }; trees.set(s, t); }
  else flush(s, t);
  return t;
}
/** The new state is a copy of s (structuredClone): it takes the tree of s and from then on stores its own. */
export function inheritTree(next: State, s: State): void { trees.set(next, { root: treeOf(s).root, dirty: new Map() }); }

const ROOT_CHECK = () => typeof process !== 'undefined' && process.env?.ACCORD_ROOT_CHECK === '1';

/** The state root is what is written in a block (`block.state`). */
export function stateRoot(s: State): HashId {
  const r = `sha256:${toHex(hOf(treeOf(s).root))}` as HashId;
  if (ROOT_CHECK()) {
    const full = `sha256:${toHex(rootOf(items(s), 0))}` as HashId;
    if (full !== r) throw new Error(`the root from the stored tree ${r} does not match the recomputed ${full}`);
  }
  return r;
}

// ---------- tracking writes to the state ----------
const targets = new WeakMap<object, object>();
/** Remove the tracking wrappers: the state and events hold only the data itself. */
export function unwrapTracked<T>(v: T, seen = new Set<object>()): T {
  if (!v || typeof v !== 'object') return v;
  const raw = (targets.get(v as object) ?? v) as Record<string, unknown>;
  if (seen.has(raw)) return raw as T;
  seen.add(raw);
  for (const k of Object.keys(raw)) {
    const x = raw[k];
    if (x && typeof x === 'object') { const u = unwrapTracked(x, seen); if (u !== x) raw[k] = u; }
  }
  return raw as T;
}
/** Which container and key a write at a path touches. */
function dirtyOf(path: string[]): { c: number; a?: string } | null {
  for (let i = 0; i < CONTAINERS.length; i++) {
    const cp = CONTAINERS[i]!.path;
    if (path.length < cp.length) continue;
    if (!cp.every((p, j) => path[j] === p)) continue;
    return path.length === cp.length ? { c: i } : { c: i, a: path[cp.length]! };
  }
  return null;
}
/** What a write replaced: enough to put it back. */
interface Write { target: object; key: PropertyKey; was: PropertyDescriptor | undefined; length: number | null }
const journals = new WeakMap<object, { log: Write[] | null }>();
/** From here on writes to a tracked state are remembered: rollback returns the state to this moment, close stops remembering. */
export function checkpoint(tracked: State): { rollback(): void; close(): void } {
  const j = journals.get(tracked);
  if (!j) throw new Error('the state is not tracked');
  if (j.log) throw new Error('a checkpoint inside a checkpoint');
  j.log = [];
  return {
    rollback() {
      for (const w of j.log!.reverse()) {
        if (w.was) Object.defineProperty(w.target, w.key, w.was); else Reflect.deleteProperty(w.target, w.key);
        if (w.length !== null) (w.target as unknown[]).length = w.length;
      }
      j.log = [];
    },
    close() { j.log = null; },
  };
}
/**
 * The state with writes tracked: every write (at any depth) marks the container and key it touched (if there is a stored tree) and
 * can be rolled back (checkpoint). Reads do not mark anything.
 */
export function trackState(s: State): State {
  const t = trees.get(s);
  const journal: { log: Write[] | null } = { log: null };
  const remember = (target: object, key: PropertyKey) => {
    journal.log?.push({ target, key, was: Reflect.getOwnPropertyDescriptor(target, key), length: Array.isArray(target) ? target.length : null });
  };
  const proxies = new WeakMap<object, object>();
  const mark = (path: string[], key: string, value?: unknown, length?: boolean) => {
    if (!t) return;
    const full = [...path, key];
    let d = dirtyOf(full);
    if (!d) {
      // the whole field that holds the container was replaced (for example, pool or members)
      for (let i = 0; i < CONTAINERS.length; i++) { const cp = CONTAINERS[i]!.path; if (cp.length > full.length && full.every((p, j) => cp[j] === p)) note({ c: i }); }
      return;
    }
    const c = CONTAINERS[d.c]!;
    if (c.array && d.a === 'length') {
      if (length && Number(value) >= ((at(s, c.path) as unknown as unknown[] | undefined)?.length ?? 0)) return;
      d = { c: d.c };
    }
    note(d);
  };
  const note = (d: { c: number; a?: string }) => {
    if (!t) return;
    const key = `${d.c}|${d.a ?? '*'}`;
    if (t.dirty.has(key)) return;
    const c = CONTAINERS[d.c]!;
    const before = d.a === undefined || c.depth === 2 ? containerLeaves(s, c, d.a).map(l => l.k) : [];
    t.dirty.set(key, { ...d, before });
  };
  const wrap = (o: object, path: string[]): object => {
    let p = proxies.get(o);
    if (p) return p;
    p = new Proxy(o, {
      get(target, k, recv) {
        const v = Reflect.get(target, k, recv);
        return typeof k === 'string' && v && typeof v === 'object' ? wrap(v, [...path, k]) : v;
      },
      set(target, k, v) {
        if (typeof k === 'string') mark(path, k, v, Array.isArray(target) && k === 'length');
        remember(target, k);
        return Reflect.set(target, k, unwrapTracked(v));
      },
      deleteProperty(target, k) {
        if (typeof k === 'string') mark(path, k);
        remember(target, k);
        return Reflect.deleteProperty(target, k);
      },
      defineProperty(target, k, desc) {
        if (typeof k === 'string') mark(path, k);
        remember(target, k);
        return Reflect.defineProperty(target, k, 'value' in desc ? { ...desc, value: unwrapTracked(desc.value) } : desc);
      },
    });
    proxies.set(o, p); targets.set(p, o);
    return p;
  };
  const top = wrap(s, []) as State;
  journals.set(top, journal);
  return top;
}

/**
 * A proof of a leaf by its key: the value (or null — no leaf) and the sibling hashes from top to bottom, down to the place where the leaf is alone in
 * its subtree. For absence: the path runs either into an empty subtree or into another leaf (other).
 */
export interface StateProof { key: StateKey; value: Json | null; siblings: string[]; other?: StateLeaf }
export function stateProof(s: State, key: StateKey): StateProof {
  const path = keyPath(key);
  let n = treeOf(s).root;
  const siblings: string[] = [];
  for (let d = 0; ; d++) {
    if (!n) return { key, value: null, siblings };
    if (n.leaf) return eq(n.path, path) ? { key, value: n.leaf.v, siblings } : { key, value: null, siblings, other: n.leaf };
    const right = bit(path, d) === 1;
    siblings.push(toHex(hOf(right ? n.l : n.r)));
    n = right ? n.r : n.l;
  }
}

/** Check a proof against the root from a block. */
export function verifyStateProof(root: HashId, p: StateProof): boolean {
  try {
    const path = keyPath(p.key);
    let h: Uint8Array;
    if (p.value !== null) h = leafHash({ k: p.key, v: p.value });
    else if (p.other) {
      const op = keyPath(p.other.k);
      if (eq(op, path)) return false;
      for (let i = 0; i < p.siblings.length; i++) if (bit(op, i) !== bit(path, i)) return false;   // the other leaf is on our path
      h = leafHash(p.other);
    } else h = ZERO;
    for (let d = p.siblings.length - 1; d >= 0; d--) {
      const sib = fromHex(p.siblings[d]!);
      h = bit(path, d) ? node(sib, h) : node(h, sib);
    }
    return `sha256:${toHex(h)}` === root;
  } catch { return false; }
}
