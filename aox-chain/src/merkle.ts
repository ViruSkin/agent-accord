// Корень состояния сети Accord — разреженное дерево Меркла (spec 12 §Корень состояния).
// Состояние раскладывается на листья «ключ → значение» с нормативными ключами; путь листа — биты SHA-256 ключа.
// Дерево сжатое: поддерево с одним листом — это сам лист. Корень не зависит от того, как реализация хранит состояние.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, concat, utf8, toHex, fromHex, type Json, type HashId } from 'aox-core';
import type { State } from './state.ts';

export type StateKey = (string | number)[];
export interface StateLeaf { k: StateKey; v: Json }

const LEAF = utf8('aox/state-leaf/v1\n'), NODE = utf8('aox/state-node/v1\n');
const ZERO = new Uint8Array(32);
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
export const leafHash = (l: StateLeaf): Uint8Array => sha256(concat(LEAF, canonicalBytes({ k: l.k, v: l.v } as unknown as Json)));
export const keyPath = (k: StateKey): Uint8Array => sha256(canonicalBytes(k as unknown as Json));
const node = (l: Uint8Array, r: Uint8Array) => (eq(l, ZERO) && eq(r, ZERO) ? ZERO : sha256(concat(NODE, l, r)));
const bit = (p: Uint8Array, i: number) => (p[i >> 3]! >> (7 - (i & 7))) & 1;

/** Поля состояния, которые раскладываются на листья. Новое поле без правила — ошибка: корень не должен его пропустить. */
const FIELDS = ['chain', 'audit', 'audits', 'ledger', 'height', 'time', 'last', 'params', 'accreditors', 'accreditations', 'passports', 'revoked', 'buckets',
  'seen', 'balances', 'issuers', 'reserves', 'redemptions', 'escrows', 'stakes', 'equivocations', 'pescrows', 'members', 'enrolled', 'rate', 'uses', 'holdings', 'pool'];

/** Листья состояния (spec 12 §Корень состояния, таблица). last в корень не входит: это id блока, который корень и содержит. */
export function stateLeaves(s: State): StateLeaf[] {
  for (const f of Object.keys(s)) if (!FIELDS.includes(f)) throw new Error(`поле состояния ${f} не входит в корень: нужно правило в spec 12`);
  const out: StateLeaf[] = [];
  const put = (k: StateKey, v: unknown) => out.push({ k, v: v as Json });
  const map1 = (kind: string, m: Record<string, unknown> | undefined) => { for (const [a, v] of Object.entries(m ?? {})) put([kind, a], v); };
  const map2 = (kind: string, m: Record<string, Record<string, unknown>> | undefined) => { for (const [a, mm] of Object.entries(m ?? {})) for (const [b, v] of Object.entries(mm)) put([kind, a, b], v); };
  put(['config'], { chain: s.chain, ledger: s.ledger, params: s.params, accreditors: s.accreditors, audit: s.audit ?? null });
  put(['head'], { height: s.height, time: s.time });
  map1('accreditation', s.accreditations);
  map1('passport', s.passports);
  map1('revoked', s.revoked);
  map1('bucket', s.buckets);
  map1('seen', s.seen);
  map2('balance', s.balances);
  map2('issuer', s.issuers);
  map2('reserve', s.reserves);
  map1('redemption', s.redemptions);
  map1('escrow', s.escrows);
  map1('stake', s.stakes);
  map1('equivocation', s.equivocations);
  map1('pescrow', s.pescrows);
  map1('audit_copy', s.audits);
  s.members.leaves.forEach((leaf, i) => put(['member', i], leaf));
  put(['members'], { root: s.members.root, roots: Object.keys(s.members.roots).sort() });
  map1('enrolled', s.enrolled);
  map2('rate', s.rate);
  map1('use', s.uses);
  map1('holding', s.holdings);
  put(['pool'], { size: s.pool.size, frontier: s.pool.frontier, root: s.pool.root, supply: s.pool.supply });
  for (const r of Object.keys(s.pool.roots)) put(['pool_root', r], true);
  for (const n of Object.keys(s.pool.nullifiers)) put(['nullifier', n], true);
  return out;
}

interface Item { path: Uint8Array; hash: Uint8Array; leaf: StateLeaf }
function rootOf(items: Item[], depth: number): Uint8Array {
  if (items.length === 0) return ZERO;
  if (items.length === 1) return items[0]!.hash;
  if (depth >= 256) throw new Error('два листа с одним путём');
  const l: Item[] = [], r: Item[] = [];
  for (const it of items) (bit(it.path, depth) ? r : l).push(it);
  return node(rootOf(l, depth + 1), rootOf(r, depth + 1));
}
const items = (s: State): Item[] => stateLeaves(s).map(leaf => ({ path: keyPath(leaf.k), hash: leafHash(leaf), leaf }));

/** Корень состояния — то, что записано в блоке (`block.state`). */
export const stateRoot = (s: State): HashId => `sha256:${toHex(rootOf(items(s), 0))}` as HashId;

/**
 * Доказательство листа по ключу: значение (или null — листа нет) и соседние хеши сверху вниз до места, где лист один в
 * своём поддереве. Для отсутствия: либо путь упирается в пустое поддерево, либо в другой лист (other).
 */
export interface StateProof { key: StateKey; value: Json | null; siblings: string[]; other?: StateLeaf }
export function stateProof(s: State, key: StateKey): StateProof {
  const path = keyPath(key);
  let cur = items(s);
  const siblings: string[] = [];
  for (let d = 0; ; d++) {
    if (cur.length === 0) return { key, value: null, siblings };
    if (cur.length === 1) {
      const it = cur[0]!;
      if (eq(it.path, path)) return { key, value: it.leaf.v, siblings };
      return { key, value: null, siblings, other: it.leaf };
    }
    const mine: Item[] = [], theirs: Item[] = [];
    for (const it of cur) (bit(it.path, d) === bit(path, d) ? mine : theirs).push(it);
    siblings.push(toHex(rootOf(theirs, d + 1)));
    cur = mine;
  }
}

/** Проверить доказательство против корня из блока. */
export function verifyStateProof(root: HashId, p: StateProof): boolean {
  try {
    const path = keyPath(p.key);
    let h: Uint8Array;
    if (p.value !== null) h = leafHash({ k: p.key, v: p.value });
    else if (p.other) {
      const op = keyPath(p.other.k);
      if (eq(op, path)) return false;
      for (let i = 0; i < p.siblings.length; i++) if (bit(op, i) !== bit(path, i)) return false;   // другой лист — на нашем пути
      h = leafHash(p.other);
    } else h = ZERO;
    for (let d = p.siblings.length - 1; d >= 0; d--) {
      const sib = fromHex(p.siblings[d]!);
      h = bit(path, d) ? node(sib, h) : node(h, sib);
    }
    return `sha256:${toHex(h)}` === root;
  } catch { return false; }
}
