// Доказательства с нулевым разглашением для закрытых кошельков (Noir + Barretenberg, UltraHonk). ADR 0009 п. 18
import { readFileSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { Barretenberg, BarretenbergSync, UltraHonkBackend, BackendType } from '@aztec/bb.js';
import { Noir, type CompiledCircuit } from '@noir-lang/noir_js';
import { toB64u, fromB64u } from 'aox-core';

/** Общие параметры для доказательств лежат в проекте, а не в домашней папке. */
export const CRS_PATH = new URL('../crs', import.meta.url).pathname;
export const DEPTH = 20;
// модуль поля BN254 (Fr)
export const FR = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
export const TAG = { NOTE: 1n, NF: 2n, NODE: 3n, OWNER: 4n } as const;

const sync = await BarretenbergSync.new({ backend: BackendType.Wasm, skipSrsInit: true });

const fr = (x: bigint): Uint8Array => { const b = new Uint8Array(32); let v = x; for (let i = 31; i >= 0; i--) { b[i] = Number(v & 255n); v >>= 8n; } return b; };
const big = (b: Uint8Array): bigint => { let v = 0n; for (const x of b) v = (v << 8n) | BigInt(x); return v; };
export const hex = (x: bigint): string => '0x' + x.toString(16).padStart(64, '0');
export const unhex = (s: string): bigint => BigInt(s);
export const isFieldHex = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s) && BigInt(s) < FR;

function perm(s: bigint[]): bigint[] {
  const r = sync.poseidon2Permutation({ inputs: s.map(fr) }) as unknown as { outputs: Uint8Array[] };
  return r.outputs.map(big);
}

/** Тот же хеш, что в схеме: губка на перестановке Poseidon2, 3 поля данных + метка. */
export function hash(xs: bigint[], tag: bigint): bigint {
  let s = [0n, 0n, 0n, tag];
  xs.forEach((x, j) => {
    s[j % 3] = (s[j % 3]! + x) % FR;
    if (j % 3 === 2 || j === xs.length - 1) s = perm(s);
  });
  return s[0]!;
}

/** Поле из произвольных байт (по SHA-256). */
export const fieldOf = (bytes: Uint8Array): bigint => big(sha256(bytes)) % FR;
const enc = new TextEncoder();
/** Валюта как поле: код ISO 4217 в байтах. */
export const assetField = (code: string): bigint => big(enc.encode(code));
/** К чему привязано доказательство: строка → поле. */
export const bindField = (s: string): bigint => fieldOf(enc.encode(s));

export const noteCommitment = (value: bigint, asset: bigint, owner: bigint, rho: bigint) => hash([value, asset, owner, rho], TAG.NOTE);
export const nullifierOf = (sk: bigint, cm: bigint) => hash([sk, cm], TAG.NF);
export const ownerOf = (sk: bigint) => hash([sk], TAG.OWNER);

// ---------- дерево записей ----------
export const ZEROS: bigint[] = (() => { const z = [0n]; for (let i = 0; i < DEPTH; i++) z.push(hash([z[i]!, z[i]!], TAG.NODE)); return z; })();

/** Дописать лист в дерево по «краю» (frontier). Возвращает новый корень. Сеть хранит только край. */
export function appendLeaf(frontier: bigint[], size: number, leaf: bigint): bigint {
  let cur = leaf, idx = size;
  for (let i = 0; i < DEPTH; i++) {
    if ((idx & 1) === 0) { frontier[i] = cur; cur = hash([cur, ZEROS[i]!], TAG.NODE); }
    else cur = hash([frontier[i]!, cur], TAG.NODE);
    idx >>= 1;
  }
  return cur;
}

/** Путь листа в дереве по всем листьям (у кошелька). */
export function merklePath(leaves: bigint[], index: number): { path: bigint[]; root: bigint } {
  let level = leaves.slice();
  const path: bigint[] = [];
  let idx = index;
  for (let i = 0; i < DEPTH; i++) {
    const sib = idx ^ 1;
    path.push(sib < level.length ? level[sib]! : ZEROS[i]!);
    const next: bigint[] = [];
    for (let k = 0; k < level.length; k += 2) next.push(hash([level[k]!, k + 1 < level.length ? level[k + 1]! : ZEROS[i]!], TAG.NODE));
    level = next; idx >>= 1;
  }
  return { path, root: level[0] ?? ZEROS[DEPTH]! };
}

// ---------- доказательства ----------
export interface PublicInputs { root: string; nf: [string, string]; cm: [string, string]; pub_in: number; pub_out: number; asset: string; binding: string }

const circuit = JSON.parse(readFileSync(new URL('../circuits/transfer/target/transfer.json', import.meta.url), 'utf8')) as CompiledCircuit;
let api: Promise<Barretenberg> | null = null;
let backend: Promise<UltraHonkBackend> | null = null;
const OPTS = { verifierTarget: 'noir-recursive' as const };      // с нулевым разглашением

function getBackend(): Promise<UltraHonkBackend> {
  api ??= Barretenberg.new({ backend: BackendType.Wasm, crsPath: CRS_PATH, threads: 4 });
  backend ??= api.then(a => new UltraHonkBackend(circuit.bytecode, a));
  return backend;
}

const publicList = (p: PublicInputs): string[] => [p.root, p.nf[0], p.nf[1], p.cm[0], p.cm[1], hex(BigInt(p.pub_in)), hex(BigInt(p.pub_out)), p.asset, p.binding];

/** Построить доказательство (у кошелька). */
export async function prove(witnessInputs: Record<string, unknown>, pub: PublicInputs): Promise<string> {
  const noir = new Noir(circuit);
  const { witness } = await noir.execute(witnessInputs as never);
  const b = await getBackend();
  const p = await b.generateProof(witness, OPTS);
  const want = publicList(pub);
  if (p.publicInputs.length !== want.length || p.publicInputs.some((x, i) => BigInt(x) !== BigInt(want[i]!))) throw new Error('открытые значения доказательства не совпали');
  return toB64u(p.proof);
}

/** Проверить доказательство (у узла сети). */
export async function verify(proof: string, pub: PublicInputs): Promise<boolean> {
  try {
    const b = await getBackend();
    return await b.verifyProof({ proof: fromB64u(proof), publicInputs: publicList(pub) }, OPTS);
  } catch { return false; }
}

export async function shutdownZk() { if (api) { const a = await api; await a.destroy(); api = null; backend = null; } }
