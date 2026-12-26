// Доказательства с нулевым разглашением для закрытых кошельков (Noir + Barretenberg, UltraHonk). ADR 0009 п. 18
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { Barretenberg, BarretenbergSync, UltraHonkBackend, BackendType } from '@aztec/bb.js';
import { Noir, type CompiledCircuit } from '@noir-lang/noir_js';
import { toB64u, fromB64u } from 'aox-core';

/**
 * Общие параметры для доказательств лежат в проекте, а не в домашней папке. Копии пакета в
 * node_modules соседних репозиториев берут их из рабочей папки aox-chain/crs, чтобы не качать
 * 50 МБ в каждый репозиторий. AOX_CRS_PATH — задать явно.
 */
export const CRS_PATH = ((): string => {
  if (process.env.AOX_CRS_PATH) return process.env.AOX_CRS_PATH;
  let dir = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
  for (let i = 0; i < 6 && dir.length > 1; i++) {
    if (existsSync(join(dir, 'aox-chain', 'crs'))) return join(dir, 'aox-chain', 'crs');
    dir = dirname(dir);
  }
  return new URL('../crs', import.meta.url).pathname;
})();
export const DEPTH = 20;
// модуль поля BN254 (Fr)
export const FR = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
export const TAG = { NOTE: 1n, NF: 2n, NODE: 3n, OWNER: 4n, LINE: 5n, AMOUNT: 6n, SECRET: 7n, MEMBER: 8n, RATE: 9n, PERSON: 10n, COND: 11n, MLEAF: 12n, MNF: 13n, MCOMMIT: 14n, TAX: 15n } as const;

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
/** Актив как поле: код (ISO 4217 или ISIN) в байтах. */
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

/** Строка закрытого эскроу: сумма, валюта, сделка, номер, получатель, плательщик, случайное. */
export const lineCommitment = (cap: bigint, asset: bigint, escrow: bigint, index: number, recipient: bigint, payer: bigint, blind: bigint) =>
  hash([cap, asset, escrow, BigInt(index), recipient, payer, blind], TAG.LINE);
/**
 * Скрытое условие залога (ADR 0087): наименьшая сумма, валюта и соль. Доказательство залога с этим хешем показывает,
 * что строки — в этой валюте и их сумма не меньше; сеть видит только хеш.
 */
export const condCommitment = (min: bigint, asset: bigint, salt: bigint) => hash([min, asset, salt], TAG.COND);
/** Скрытая сумма в факте (например, фактическая сумма сборки или доля в решении арбитра). */
export const amountCommitment = (value: bigint, blind: bigint) => hash([value, blind], TAG.AMOUNT);
/** Сделка как поле. */
export const escrowField = (id: string) => fieldOf(enc.encode(id));
/** Лист списка участников с паспортом: H(H(secret), quota). */
export const memberLeaf = (secretHash: bigint, quota: number) => hash([secretHash, BigInt(quota)], TAG.MEMBER);
export const secretHashOf = (secret: bigint) => hash([secret], TAG.SECRET);
export const rateNullifier = (secret: bigint, epoch: number, k: number) => hash([secret, BigInt(epoch), BigInt(k)], TAG.RATE);
/** Метка человека в области scope (схема person): одна на паспорт, номера k нет. */
export const personNullifier = (secret: bigint, scope: number) => hash([secret, BigInt(scope)], TAG.PERSON);
/** Область метки голосования (ADR 0100): 2^42 + 40 бит хеша id — не пересекается с областями отзывов (2^40…2^41). */
export function voteScope(ballot: string): number {
  const h = sha256(enc.encode(`aox/vote/v1\n${ballot}`));
  return 2 ** 42 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!) % 2 ** 40;
}
/** К чему приложена метка: голосование и выбор — переставить голос на другой вариант нельзя. */
export const voteMessage = (ballot: string, choice: number) => hex(fieldOf(enc.encode(`aox/vote/v1\n${ballot}\n${choice}`)));
/** Минута сети: окно лимита. */
export const EPOCH_MS = 60_000;
export const randomField = () => fieldOf(crypto.getRandomValues(new Uint8Array(32)));

// ---------- доказательства ----------
export type CircuitName = 'transfer' | 'lock' | 'claim' | 'ratelimit' | 'person' | 'groupsum' | 'move' | 'moveout' | 'spend' | 'claimtax';
/** Строк в таблице налоговых ставок сети (схема claimtax, ADR 0099). */
export const TAX_ROWS = 8;
/** Строка таблицы ставок: валюта, ставка в базисных пунктах, владелец закрытого кошелька казны (поле). */
export interface TaxRow { currency: string; bp: number; owner: string }
/** Таблица ставок в виде входов схемы: пустые строки — нули. Порядок — как в сети. */
export function taxTable(rows: TaxRow[]): { assets: bigint[]; bps: bigint[]; owners: bigint[] } {
  if (rows.length > TAX_ROWS) throw new Error(`ставок не больше ${TAX_ROWS}`);
  const pad = <T>(xs: T[], z: T) => [...xs, ...Array(TAX_ROWS - xs.length).fill(z)] as T[];
  return { assets: pad(rows.map(r => assetField(r.currency)), 0n), bps: pad(rows.map(r => BigInt(r.bp)), 0n), owners: pad(rows.map(r => unhex(r.owner)), 0n) };
}
/** Хеш таблицы ставок — открытый вход tax_cm. */
export function taxCommitment(rows: TaxRow[]): bigint {
  const t = taxTable(rows), flat: bigint[] = [];
  for (let j = 0; j < TAX_ROWS; j++) flat.push(t.assets[j]!, t.bps[j]!, t.owners[j]!);
  return hash(flat, TAG.TAX);
}
/** Налог с выплаты: целая часть pay × bp / 10000 — так же, как в схеме. */
export const taxOf = (pay: number, bp: number) => Number((BigInt(pay) * BigInt(bp)) / 10000n);
/** Взносов в одном доказательстве суммы группы (схема groupsum). */
export const GROUP_N = 32;
/** Открытые значения суммы пачки группы: хеши скрытых условий (ноль — пусто), валюта, порог пачки. */
export interface GroupSumInputs { cond: string[]; asset: string; floor: number }
export interface RateInputs { root: string; epoch: number; nf: string; msg: string }
export interface PersonInputs { root: string; scope: number; nf: string; msg: string }
export interface PublicInputs { root: string; nf: [string, string]; cm: [string, string]; pub_in: number; pub_out: number; asset: string; binding: string }
export interface LockInputs { root: string; nf: [string, string]; cm_change: string; line_cm: [string, string, string, string]; escrow: string;
  /** Номер выплаты плана для каждой строки (99 — пустая строка). */
  line_index: [number, number, number, number];
  /** Открытая нижняя граница суммы строк. */
  total_min: number;
  /** Скрытое условие залога (condCommitment) или ноль. */
  cond: string }
/** Перенос строки (схема move): исходная строка, остаток в исходной сделке, строки в сделке назначения. */
export interface MoveInputs { src_escrow: string; src_index: number; src_line_cm: string; rem_cm: string; escrow: string; line_cm: [string, string, string, string];
  line_index: [number, number, number, number]; total_min: number; cond: string }
/**
 * Скрытый перенос (схема moveout, ADR 0095): корень дерева, метка траты листа, сделка назначения и хеш её условий,
 * срок, back (0 — в сделку, 1 — назад себе), строки назначения, остаток — запись себе.
 */
export interface MoveOutInputs { root: string; nf: string; escrow: string; terms: string; until: number; back: 0 | 1; line_cm: [string, string, string, string];
  line_index: [number, number, number, number]; total_min: number; cond: string; rem_cm: string }
export interface ClaimInputs { escrow: string; index: number; line_cm: string; mode: 0 | 1; src_cm: string; cm_pay: string; cm_rest: string }

const load = (n: CircuitName) => JSON.parse(readFileSync(new URL(`../circuits/${n}/target/${n}.json`, import.meta.url), 'utf8')) as CompiledCircuit;
const circuits: Record<CircuitName, CompiledCircuit> = { transfer: load('transfer'), lock: load('lock'), claim: load('claim'), ratelimit: load('ratelimit'), person: load('person'), groupsum: load('groupsum'), move: load('move'), moveout: load('moveout'), spend: load('spend'), claimtax: load('claimtax') };
let api: Promise<Barretenberg> | null = null;
const backends = new Map<CircuitName, Promise<UltraHonkBackend>>();
const OPTS = { verifierTarget: 'noir-recursive' as const };      // с нулевым разглашением

function getBackend(n: CircuitName): Promise<UltraHonkBackend> {
  api ??= Barretenberg.new({ backend: BackendType.Wasm, crsPath: CRS_PATH, threads: 4 });
  let b = backends.get(n);
  if (!b) { b = api.then(a => new UltraHonkBackend(circuits[n].bytecode, a)); backends.set(n, b); }
  return b;
}

export const transferPublic = (p: PublicInputs): string[] => [p.root, p.nf[0], p.nf[1], p.cm[0], p.cm[1], hex(BigInt(p.pub_in)), hex(BigInt(p.pub_out)), p.asset, p.binding];
export const lockPublic = (p: LockInputs): string[] => [p.root, p.nf[0], p.nf[1], p.cm_change, ...p.line_cm, p.escrow, ...p.line_index.map(i => hex(BigInt(i))), hex(BigInt(p.total_min)), p.cond];
export const ratePublic = (p: RateInputs): string[] => [p.root, hex(BigInt(p.epoch)), p.nf, p.msg];
export const personPublic = (p: PersonInputs): string[] => [p.root, hex(BigInt(p.scope)), p.nf, p.msg];
export const groupSumPublic = (p: GroupSumInputs): string[] => {
  if (!Array.isArray(p.cond) || p.cond.length !== GROUP_N) throw new Error(`cond: ${GROUP_N} значений`);
  return [...p.cond, p.asset, hex(BigInt(p.floor))];
};
/** Доказать сумму пачки группы: взносы (наименьшая сумма и соль скрытого условия каждого) — не меньше порога floor. */
export async function proveGroupSum(items: { min: number; salt: string }[], currency: string, floor: number): Promise<{ proof: string; inputs: GroupSumInputs }> {
  if (!items.length || items.length > GROUP_N) throw new Error(`от 1 до ${GROUP_N} взносов`);
  const asset = assetField(currency);
  const pad = <T>(xs: T[], z: T) => [...xs, ...Array(GROUP_N - xs.length).fill(z)] as T[];
  const inputs: GroupSumInputs = { cond: pad(items.map(i => hex(condCommitment(BigInt(i.min), asset, unhex(i.salt)))), hex(0n)), asset: hex(asset), floor };
  const proof = await proveWith('groupsum', { min: pad(items.map(i => String(i.min)), '0'), salt: pad(items.map(i => i.salt), hex(0n)), cond: inputs.cond, asset: inputs.asset, target: String(floor) }, groupSumPublic(inputs));
  return { proof, inputs };
}
export const movePublic = (p: MoveInputs): string[] => [p.src_escrow, hex(BigInt(p.src_index)), p.src_line_cm, p.rem_cm, p.escrow, ...p.line_cm, ...p.line_index.map(i => hex(BigInt(i))), hex(BigInt(p.total_min)), p.cond];
export const moveOutPublic = (p: MoveOutInputs): string[] => [p.root, p.nf, p.escrow, p.terms, hex(BigInt(p.until)), hex(BigInt(p.back)), ...p.line_cm, ...p.line_index.map(i => hex(BigInt(i))), hex(BigInt(p.total_min)), p.cond, p.rem_cm];
/** Назначение скрытого переноса, как его называет факт: сделка назначения, хеш её условий (hashId → поле), соль. */
export const moveCommit = (escrow: string, terms: string, salt: bigint) => hash([escrowField(escrow), escrowField(terms), salt], TAG.MCOMMIT);
/** Лист скрытого переноса в дереве записей: строка, назначение (commit), срок. */
export const moveLeaf = (lineCm: bigint, commit: bigint, until: number) => hash([lineCm, commit, BigInt(until)], TAG.MLEAF);
/** Метка траты листа скрытого переноса: от секрета плательщика и строки — у всех листов одной строки одна. */
export const moveNullifier = (sk: bigint, lineCm: bigint) => hash([sk, lineCm], TAG.MNF);
export const claimPublic = (p: ClaimInputs): string[] => [p.escrow, hex(BigInt(p.index)), p.line_cm, hex(BigInt(p.mode)), p.src_cm, p.cm_pay, p.cm_rest];
/** Получение облагаемой строки (схема claimtax): входы claim, хеш таблицы ставок и запись налога казне. */
export interface ClaimTaxInputs extends ClaimInputs { tax_cm: string; cm_tax: string }
export const claimTaxPublic = (p: ClaimTaxInputs): string[] => [...claimPublic(p), p.tax_cm, p.cm_tax];

/**
 * Один движок доказательств на процесс: обращения к нему идут по очереди (одновременные вызовы
 * WASM-движка из разных сторон в одном процессе небезопасны).
 */
let engine: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = engine.then(fn, fn);
  engine = run.catch(() => {});
  return run;
}

/** Построить доказательство (у кошелька). */
export async function proveWith(n: CircuitName, witnessInputs: Record<string, unknown>, publicList: string[]): Promise<string> {
  const noir = new Noir(circuits[n]);
  const { witness } = await noir.execute(witnessInputs as never);
  const backend = await getBackend(n);
  const p = await serial(() => backend.generateProof(witness, OPTS));
  if (p.publicInputs.length !== publicList.length || p.publicInputs.some((x, i) => BigInt(x) !== BigInt(publicList[i]!))) throw new Error('открытые значения доказательства не совпали');
  return toB64u(p.proof);
}

/** Проверить доказательство (у узла сети). */
export async function verifyWith(n: CircuitName, proof: string, publicList: string[]): Promise<boolean> {
  try { const backend = await getBackend(n); return await serial(() => backend.verifyProof({ proof: fromB64u(proof), publicInputs: publicList }, OPTS)); }
  catch { return false; }
}

export const prove = (w: Record<string, unknown>, pub: PublicInputs) => proveWith('transfer', w, transferPublic(pub));
export const verify = (proof: string, pub: PublicInputs) => verifyWith('transfer', proof, transferPublic(pub));

export async function shutdownZk() { if (api) { const a = await api; await a.destroy(); api = null; backends.clear(); } }
