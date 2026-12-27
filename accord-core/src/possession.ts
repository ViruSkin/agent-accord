// Доказательство хранения без запроса (spec 13 §Доказательство хранения, ADR 0056). Файл делится на куски, корень
// дерева Меркла кусков — в квитанции хранилища. В сроки из договора хранилище само показывает случайные куски с путями
// до корня; какие куски — решает маяк сети (id первого блока не раньше срока), которого до срока не знает никто.
// Владельцу файл для проверки не нужен — только корень из квитанции.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import type { HashId } from './canonical.ts';

export const POSSESSION_CHUNK = 4096;
/** Кусков в одном доказательстве: держит долю f файла — пройдёт с вероятностью f^k. */
export const POSSESSION_K = 64;
export const POSSESSION_DOMAIN = 'accord/possession/v1\n';
export const MT_STORAGE_POSSESSION_SUBSCRIBE = 'storage.possession.subscribe';
export const MT_STORAGE_POSSESSION_PUSH = 'storage.possession.push';

export interface Beacon { chain: string; height: number; time: number; id: string }
export interface PossessionChunk { i: number; data: string; path: string[] }
export interface PossessionProof { v: 1; storage: Did; owner: Did; blob: HashId; root: HashId; size: number; check: string; beacon: Beacon; chunks: PossessionChunk[]; sig: string }

const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const u32 = (n: number) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const leaf = (i: number, chunk: Uint8Array) => sha256(concat(new Uint8Array([0]), u32(i), chunk));
const node = (l: Uint8Array, r: Uint8Array) => sha256(concat(new Uint8Array([1]), l, r));
const chunksOf = (size: number) => Math.max(1, Math.ceil(size / POSSESSION_CHUNK));
const chunk = (bytes: Uint8Array, i: number) => bytes.subarray(i * POSSESSION_CHUNK, Math.min(bytes.length, (i + 1) * POSSESSION_CHUNK));

/** Уровни дерева: нечётный узел поднимается без пары. */
function levels(bytes: Uint8Array): Uint8Array[][] {
  let lv: Uint8Array[] = Array.from({ length: chunksOf(bytes.length) }, (_, i) => leaf(i, chunk(bytes, i)) as Uint8Array);
  const out: Uint8Array[][] = [lv];
  while (lv.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < lv.length; i += 2) next.push(i + 1 < lv.length ? node(lv[i]!, lv[i + 1]!) : lv[i]!);
    out.push(lv = next);
  }
  return out;
}
/** Корень дерева кусков файла: его хранилище подписывает в квитанции. */
export function chunkRoot(bytes: Uint8Array): HashId { return `sha256:${hex(levels(bytes).at(-1)![0]!)}` as HashId; }

/** Какие куски показать: от маяка, файла и срока; k разных (или все, если кусков меньше). */
export function challengeIndices(beacon: Beacon, root: HashId, size: number, check: string, k = POSSESSION_K): number[] {
  const n = chunksOf(size), want = Math.min(k, n), got = new Set<number>();
  for (let j = 0; got.size < want; j++) {
    const h = sha256(utf8(`${POSSESSION_DOMAIN}${beacon.chain}|${beacon.id}|${root}|${check}|${j}`));
    got.add((((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0) % n);
  }
  return [...got].sort((a, b) => a - b);
}

const FIELDS = ['v', 'storage', 'owner', 'blob', 'root', 'size', 'check', 'beacon', 'chunks'] as const;
const proofBytes = (p: Omit<PossessionProof, 'sig'>) => { const u: Record<string, unknown> = {}; for (const k of FIELDS) u[k] = p[k]; return concat(utf8(POSSESSION_DOMAIN), canonicalBytes(u as Json)); };

/** Хранилище: доказательство по сроку check и маяку этого срока — куски с путями до корня. */
export function provePossession(keys: KeyPair, o: { owner: Did; blob: HashId; bytes: Uint8Array; check: string; beacon: Beacon; k?: number }): PossessionProof {
  const lv = levels(o.bytes), root = `sha256:${hex(lv.at(-1)![0]!)}` as HashId;
  const chunks = challengeIndices(o.beacon, root, o.bytes.length, o.check, o.k).map(i => {
    const path: string[] = [];
    let j = i;
    for (let d = 0; d < lv.length - 1; d++) { const sib = j ^ 1; path.push(sib < lv[d]!.length ? toB64u(lv[d]![sib]!) : ''); j >>= 1; }
    return { i, data: toB64u(chunk(o.bytes, i)), path };
  });
  const u = { v: 1 as const, storage: keys.did, owner: o.owner, blob: o.blob, root, size: o.bytes.length, check: o.check, beacon: o.beacon, chunks };
  return { ...u, sig: toB64u(signBytes(keys, proofBytes(u))) };
}

/**
 * Проверить доказательство: подпись хранилища, корень и размер — из квитанции, маяк — тот, что сеть дала на этот срок
 * (его владелец берёт у сети сам), куски — ровно те, что выбрал маяк, и сходятся с корнем.
 */
/** expect.owner — чьё хранение проверяем: доказательство для другого владельца того же файла не засчитывается (spec 13). */
export function possessionErrors(raw: unknown, expect: { storage: Did; owner: Did; blob: HashId; root: HashId; size: number; check: string; beacon: Beacon; k?: number }): string[] {
  const p = raw as PossessionProof;
  if (!p || typeof p !== 'object' || p.v !== 1 || !isDid(p.storage) || !Array.isArray(p.chunks) || typeof p.sig !== 'string') return ['доказательство хранения: поля'];
  const e: string[] = [];
  for (const k of Object.keys(p)) if (![...FIELDS, 'sig'].includes(k as never)) e.push(`${k}: лишнее поле`);
  if (p.storage !== expect.storage || p.blob !== expect.blob || p.root !== expect.root || p.size !== expect.size) e.push('не тот файл, корень или хранилище');
  if (p.owner !== expect.owner) e.push('доказательство хранения другого владельца');
  if (p.check !== expect.check) e.push('не тот срок');
  if (JSON.stringify(p.beacon) !== JSON.stringify(expect.beacon)) e.push('маяк не тот, что дала сеть на этот срок');
  if (e.length) return e;
  let ok = false;
  try { ok = verifyBytes(p.storage, fromB64u(p.sig), proofBytes(p)); } catch { /* */ }
  if (!ok) return ['подпись хранилища не сходится'];
  const want = challengeIndices(expect.beacon, expect.root, expect.size, expect.check, expect.k);
  if (JSON.stringify(p.chunks.map(c => c.i)) !== JSON.stringify(want)) return ['куски не те, что выбрал маяк'];
  const n = chunksOf(expect.size), rootHex = expect.root.slice('sha256:'.length);
  for (const c of p.chunks) {
    let data: Uint8Array, h: Uint8Array = new Uint8Array();
    try { data = fromB64u(c.data); } catch { return [`кусок ${c.i}: данные`]; }
    const len = c.i === n - 1 ? expect.size - c.i * POSSESSION_CHUNK : POSSESSION_CHUNK;
    if (data.length !== (expect.size === 0 ? 0 : len)) return [`кусок ${c.i}: размер`];
    h = leaf(c.i, data);
    let j = c.i;
    for (const s of c.path) { if (s) { const sib = fromB64u(s); h = j & 1 ? node(sib, h) : node(h, sib); } j >>= 1; }
    if (hex(h) !== rootHex) return [`кусок ${c.i} не сходится с корнем`];
  }
  return [];
}
