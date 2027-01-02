// A light wallet (spec 12 §Light wallet, ADR 0180): it does not follow the whole network. It learns of its notes from whoever made them, takes the paths
// of the trees by large chunks and hears the deals by groups: the node sees which chunk and which group, not which note and which deal.
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8, type Json } from 'accord-core';
import { DEPTH, TAG, ZEROS, hash, hex, unhex } from './zk.ts';
import type { StateKey } from './merkle.ts';

/** Leaves of one chunk of a tree: 2^16. Inside it there are 256 blocks of 256 leaves. */
export const CHUNK_BITS = 16, CHUNK = 2 ** CHUNK_BITS, BLOCK_BITS = 8, BLOCK = 2 ** BLOCK_BITS;
/** Trees a wallet needs paths of: the notes, the list of passports (§Anonymous sender), the roll of people (§Secret ballot). */
export type TreeName = 'notes' | 'members' | 'people';
/** What is above the leaves of a chunk: the roots of its blocks and the siblings from the chunk up to the root. */
export interface TreePart { size: number; root: string; chunks: Record<string, { mid: string[]; up: string[] }> }
/** How many chunks one request may name. */
export const MAX_CHUNKS = 16;
/** The leaf is not at this place: unlike a failure of the node this says something about the leaf. */
export class LeafAbsent extends Error {}

const half = (n: number) => Math.floor(n / 2), sibling = (n: number) => (n % 2 ? n - 1 : n + 1);
/** at — a node of the tree by level and number; undefined — an empty subtree. */
export function treePart(at: (level: number, i: number) => bigint | undefined, size: number, root: bigint, chunks: number[]): TreePart {
  const one = (c: number) => {
    const mid: string[] = [], up: string[] = [];
    for (let j = 0; j < BLOCK && (c * BLOCK + j) * BLOCK < size; j++) mid.push(hex(at(BLOCK_BITS, c * BLOCK + j) ?? ZEROS[BLOCK_BITS]!));
    for (let level = CHUNK_BITS, i = c; level < DEPTH; level++, i = half(i)) up.push(hex(at(level, sibling(i)) ?? ZEROS[level]!));
    return { mid, up };
  };
  return { size, root: hex(root), chunks: Object.fromEntries(chunks.map(c => [c, one(c)])) };
}
/** The siblings of a node among these nodes of one level, for so many levels up. */
function climb(nodes: bigint[], level: number, i: number, levels: number): { path: bigint[]; top: bigint } {
  const path: bigint[] = [];
  let row = nodes;
  for (let l = level; l < level + levels; l++, i = half(i)) {
    path.push(row[sibling(i)] ?? ZEROS[l]!);
    const next: bigint[] = [];
    for (let k = 0; k < row.length; k += 2) next.push(hash([row[k]!, row[k + 1] ?? ZEROS[l]!], TAG.NODE));
    row = next;
  }
  return { path, top: row[0] ?? ZEROS[level + levels]! };
}
const rootFrom = (leaf: bigint, index: number, path: bigint[]) => path.reduce((h, s, l) => hash(Math.floor(index / 2 ** l) % 2 ? [s, h] : [h, s], TAG.NODE), leaf);
export const leafBytes = (leaves: string[]): Uint8Array => Buffer.from(leaves.map(x => x.slice(2).padStart(64, '0')).join(''), 'hex');

/** One leaf whose path is needed. low — its siblings inside the chunk, if they are known for good. */
export interface Place { index: number; leaf: bigint; low?: string[] | undefined }
/** All the paths under one root. low — for whole chunks of the note tree: they do not change any more. */
export interface Paths { root: bigint; paths: bigint[][]; low: (string[] | undefined)[] }

/** The trees as a light wallet sees them: whole chunks of leaves, checked against the root the validators have signed. */
export class LightTrees {
  private leaves = new Map<string, Uint8Array>();
  constructor(private readonly url: string, private readonly proven: (key: StateKey) => Promise<Json | null>) {}

  private async get(path: string): Promise<Response> {
    const r = await fetch(new URL(path, this.url), { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`the node did not give a part of the tree: HTTP ${r.status}`);
    return r;
  }
  /** The leaves of a chunk, at least so many. The whole chunk is asked for: which of them is ours the node does not learn. */
  private async chunk(q: string, c: number, need: number, anew: boolean): Promise<Uint8Array> {
    const k = `${q}&${c}`, had = anew ? new Uint8Array() : this.leaves.get(k) ?? new Uint8Array();
    if (had.length >= need * 32) return had;
    const more = new Uint8Array(await (await this.get(`/tree/leaves?${q}&chunk=${c}&from=${had.length / 32}`)).arrayBuffer()), all = new Uint8Array(had.length + more.length);
    all.set(had); all.set(more, had.length);
    if (all.length < need * 32 || all.length % 32 || all.length > CHUNK * 32) throw new Error('the node did not give the whole chunk');
    this.leaves.set(k, all);
    // the last ones are kept: a wallet pays with fresh notes more often than with old ones
    if (this.leaves.size > 8) this.leaves.delete(this.leaves.keys().next().value!);
    return all;
  }
  /** The paths of these leaves. ballot — the roll of people as it was when this ballot was opened. */
  async paths(of: TreeName, places: Place[], ballot?: string): Promise<Paths> {
    const q = `of=${of}${ballot === undefined ? '' : `&ballot=${encodeURIComponent(ballot)}`}`, chunks = [...new Set(places.map(p => Math.floor(p.index / CHUNK)))].sort((a, b) => a - b);
    if (chunks.length > MAX_CHUNKS) throw new Error(`at most ${MAX_CHUNKS} chunks at a time`);
    const part = await (await this.get(`/tree?${q}&chunks=${chunks.join(',')}`)).json() as TreePart, paths: bigint[][] = [], lows: (string[] | undefined)[] = [];
    for (const p of places) {
      const c = Math.floor(p.index / CHUNK), x = part.chunks[c], size = Math.min(CHUNK, part.size - c * CHUNK), at = p.index % CHUNK, b = half256(at);
      if (!x || x.up.length !== DEPTH - CHUNK_BITS || x.mid.length > BLOCK) throw new Error('the node gave another part of the tree');
      if (at >= size) throw new LeafAbsent('there is no such place in the tree yet');
      let low = p.low?.map(unhex);
      if (!low) {
        const mid = x.mid.map(unhex), inBlock = async (anew: boolean) => {
          const bytes = await this.chunk(q, c, size, anew), block = bytes.subarray(b * BLOCK * 32, Math.min(size, (b + 1) * BLOCK) * 32);
          return Array.from({ length: block.length / 32 }, (_, i) => unhex('0x' + Buffer.from(block.subarray(i * 32, i * 32 + 32)).toString('hex')));
        };
        let own = await inBlock(false), lower = climb(own, 0, at % BLOCK, BLOCK_BITS);
        // the lists of people change in place: what we kept is out of date
        if (lower.top !== mid[b]) { own = await inBlock(true); lower = climb(own, 0, at % BLOCK, BLOCK_BITS); }
        if (own[at % BLOCK] !== p.leaf) throw new LeafAbsent('the leaf is not at this place of the tree');
        low = [...lower.path, ...climb(mid, BLOCK_BITS, b, CHUNK_BITS - BLOCK_BITS).path];
      }
      const path = [...low, ...x.up.map(unhex)];
      if (hex(rootFrom(p.leaf, p.index, path)) !== part.root) throw new Error('the part of the tree does not match its root');
      paths.push(path); lows.push(of === 'notes' && size === CHUNK ? low.map(hex) : undefined);
    }
    if (!await this.known(of, part.root, ballot)) throw new Error('the node gave a tree that is not the network\'s');
    return { root: unhex(part.root), paths, low: lows };
  }
  private async known(of: TreeName, root: string, ballot?: string): Promise<boolean> {
    if (of === 'notes') return await this.proven(['pool_root', root]) === true;
    if (ballot !== undefined) return (await this.proven(['ballot', ballot]) as { roll?: { root: string } } | null)?.roll?.root === root;
    const v = await this.proven([of]) as { root: string; roots: string[] } | null;
    return !!v && (v.root === root || v.roots.includes(root));
  }
}
const half256 = (n: number) => Math.floor(n / BLOCK);

// ---------- groups of events ----------
/** How many bits of a group's number a client may ask for at most. */
export const MAX_GROUP_BITS = 24;
/** The first 32 bits of the hash of a deal's, a purse's or an operation's id. */
export function groupHash(id: string): number { const h = sha256(utf8(id)); return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0; }
export const groupOf = (h: number, bits: number): number => (bits ? h >>> (32 - bits) : 0);
/**
 * How finely to divide: one group for a network of less than about eight million notes, twice as many groups for every doubling after that. A group then stays
 * about as busy as a small network, and a deal stays among as many others.
 */
export const groupBits = (notes: number): number => Math.min(MAX_GROUP_BITS, Math.max(0, Math.floor(Math.log2(Math.max(1, notes) / CHUNK)) - 6));
/** Deals asked for together with ours, so that the node does not learn which one is ours. */
export const DECOYS = 7;

/**
 * What the maker of a note tells its owner: with this alone a light wallet knows its money. Sent sealed. It gives nobody the right to the money: only the owner's key spends the note.
 */
export interface NoteSlip { v: 0; owner: string; value: number; currency: string; rho: string; cm: string; index: number }
export const isSlip = (x: unknown): x is NoteSlip => {
  const s = x as NoteSlip, f = (h: unknown) => typeof h === 'string' && /^0x[0-9a-f]{64}$/.test(h);
  return !!s && s.v === 0 && f(s.owner) && f(s.rho) && f(s.cm) && typeof s.currency === 'string' && Number.isSafeInteger(s.value) && s.value > 0 && Number.isSafeInteger(s.index) && s.index >= 0;
};
