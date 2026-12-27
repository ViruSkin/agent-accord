// Идентичность и ключи. spec: 01; ADR 0019
// Участник — набор ключей: классика (Ed25519, X25519) и постквантовые (ML-DSA-87, ML-KEM-1024), у корневых
// участников ещё и SLH-DSA. did — хеш набора; каждая подпись несёт набор целиком и подписи ВСЕМИ его ключами.
// Сломают один алгоритм — подпись держат остальные. Новый алгоритм — новое имя в наборе, без форка.
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_256f } from '@noble/post-quantum/slh-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58 } from '@scure/base';
import { concat, fromB64u, toB64u, toHex, utf8 } from './bytes.ts';
import { canonicalBytes, hashId, type HashId, type Json } from './canonical.ts';

/** Идентификатор участника: did:accord:z + base58btc(SHA-256(канонический набор ключей)). */
export type Did = `did:accord:z${string}`;
const DID_PREFIX = 'did:accord:z';

/** Алгоритмы подписи: каждый ключ набора подписывает каждое сообщение. */
export const SIG_ALGS = ['ed25519', 'ml-dsa-87', 'slh-dsa-sha2-256f'] as const;
/** Алгоритмы согласования ключа для шифрования: общий секрет — из обоих. */
export const KEM_ALGS = ['x25519', 'ml-kem-1024'] as const;
export type SigAlg = typeof SIG_ALGS[number];
export type KemAlg = typeof KEM_ALGS[number];

export interface PublicKey<A extends string = string> { alg: A; pk: string } // pk — base64url
/** Набор открытых ключей. next — хеш открытых ключей следующего набора (заранее объявленная смена ключей). */
export interface KeySet { v: 1; sign: PublicKey<SigAlg>[]; kem: PublicKey<KemAlg>[]; next: HashId }

/**
 * Смена ключей (spec 01 §Смена ключей): новый набор, чьи открытые ключи дают хеш, объявленный в next предыдущего.
 * Подписана самим новым набором — только тот, у кого есть объявленный заранее секрет, может её сделать. n — номер
 * нового набора (первый — 0, после первой смены — 1), prev — hashId предыдущего набора, at — когда сменены.
 */
export interface KeyRotation { v: 1; did: Did; n: number; prev: HashId; keys: KeySet; at: string; sig: string }

/**
 * Пара ключей участника. secretKey — секрет нынешнего набора (32 байта), из него выводятся все его ключи. После смены
 * ключей объект меняется на месте (did тот же), так что все, кто держит ссылку, подписывают уже новым набором.
 */
export interface KeyPair {
  did: Did;
  keyset: KeySet;
  secretKey: Uint8Array;
  /** корневой набор: с SLH-DSA (аккредиторы, эмитенты — то, что живёт десятилетиями) */
  root: boolean;
  /** номер нынешнего набора: 0 — первый, растёт с каждой сменой */
  gen: number;
  /** первый набор: его хеш — did */
  inception: KeySet;
  /** смены ключей по порядку, от первого набора до нынешнего */
  rotations: KeyRotation[];
  /** секреты прежних наборов — чтобы открыть данные, запечатанные для них раньше */
  previous: Uint8Array[];
  /** секрет первого набора: из него выводится то, что со сменой ключей меняться не должно (адрес кошелька) */
  origin: Uint8Array;
}

interface Secrets { ed: Uint8Array; dsa: Uint8Array; slh?: Uint8Array; x: Uint8Array; kem: Uint8Array }
const secrets = new WeakMap<KeyPair, Secrets>();

const derive = (seed: Uint8Array, label: string, n: number) => hkdf(sha256, seed, undefined, utf8('accord/key/v1 ' + label), n);

function material(seed: Uint8Array, root: boolean) {
  const edSk = derive(seed, 'ed25519', 32);
  const dsa = ml_dsa87.keygen(derive(seed, 'ml-dsa-87', 32));
  const slh = root ? slh_dsa_sha2_256f.keygen(derive(seed, 'slh-dsa-sha2-256f', 96)) : null;
  const xSk = derive(seed, 'x25519', 32);
  const kem = ml_kem1024.keygen(derive(seed, 'ml-kem-1024', 64));
  const pub = {
    sign: [
      { alg: 'ed25519' as const, pk: toB64u(ed25519.getPublicKey(edSk)) },
      { alg: 'ml-dsa-87' as const, pk: toB64u(dsa.publicKey) },
      ...(slh ? [{ alg: 'slh-dsa-sha2-256f' as const, pk: toB64u(slh.publicKey) }] : []),
    ],
    kem: [
      { alg: 'x25519' as const, pk: toB64u(x25519.getPublicKey(xSk)) },
      { alg: 'ml-kem-1024' as const, pk: toB64u(kem.publicKey) },
    ],
  };
  return { pub, sec: { ed: edSk, dsa: dsa.secretKey, ...(slh ? { slh: slh.secretKey } : {}), x: xSk, kem: kem.secretKey } as Secrets };
}

/** did набора ключей. */
export const didOf = (ks: KeySet): Did => `${DID_PREFIX}${base58.encode(sha256(canonicalBytes(ks)))}`;

/** Хеш открытых ключей набора из секрета — то, что объявляют в next. */
export const nextCommitment = (seed: Uint8Array, opts: { root?: boolean } = {}): HashId => hashId(material(seed, !!opts.root).pub);
/** Секрет следующего набора, если отдельного не задали: выводится из нынешнего (spec 01 §Главный секрет). */
export const derivedNextSecret = (seed: Uint8Array) => derive(seed, 'next', 32);

/**
 * Пара ключей из секрета. next — отдельный секрет следующего набора (или его хеш, если сам секрет хранится в другом
 * месте): тогда украденный нынешний секрет не даёт сменить ключи за владельца. Без next следующий выводится из seed.
 */
export function keyPairFromSeed(seed: Uint8Array, opts: { root?: boolean; next?: Uint8Array | HashId } = {}): KeyPair {
  if (seed.length !== 32) throw new TypeError('seed должен быть 32 байта');
  const root = !!opts.root;
  const now = material(seed, root);
  // открытые ключи следующего набора до смены нигде не показаны — только их хеш
  const next = typeof opts.next === 'string' ? opts.next : hashId(material(opts.next ?? derivedNextSecret(seed), root).pub);
  const keyset: KeySet = { v: 1, sign: now.pub.sign, kem: now.pub.kem, next };
  const k: KeyPair = { did: didOf(keyset), keyset, secretKey: seed.slice(), root, gen: 0, inception: keyset, rotations: [], previous: [], origin: seed.slice() };
  secrets.set(k, now.sec);
  book.set(k.did, { inception: keyset, rotations: [], keyset });
  return k;
}

/**
 * Восстановить пару после смен ключей: секрет нынешнего набора, хеш следующего, первый набор и смены, секреты прежних.
 * Смены проверяются; нынешний набор должен быть последним из них.
 */
export function keyPairFromHistory(input: { seed: Uint8Array; root?: boolean; next: HashId; inception: KeySet; rotations: KeyRotation[]; previous: Uint8Array[] }): KeyPair {
  const root = !!input.root, did = didOf(input.inception);
  const h = historyErrors(did, input.inception, input.rotations);
  if (h.errors.length) throw new Error(`история ключей: ${h.errors.join('; ')}`);
  const now = material(input.seed, root);
  const keyset: KeySet = { v: 1, sign: now.pub.sign, kem: now.pub.kem, next: input.next };
  if (canonicalBytes(keyset).join() !== canonicalBytes(h.keyset).join()) throw new Error('секрет не от последнего набора в истории');
  const k: KeyPair = { did, keyset, secretKey: input.seed.slice(), root, gen: input.rotations.length, inception: input.inception, rotations: input.rotations.slice(),
    previous: input.previous.map(p => p.slice()), origin: (input.previous[0] ?? input.seed).slice() };
  secrets.set(k, now.sec);
  learn(did, input.inception, input.rotations);
  return k;
}

const ROT_DOMAIN = utf8('accord/keys/v1\n');
const rotationBytes = (r: Omit<KeyRotation, 'sig'>) => concat(ROT_DOMAIN, canonicalBytes({ v: r.v, did: r.did, n: r.n, prev: r.prev, keys: r.keys, at: r.at }));

/**
 * Сменить ключи на объявленный набор. nextSeed — секрет, чей хеш объявлен в next нынешнего набора; after — секрет
 * набора после него (его хеш попадёт в next нового). Пара меняется на месте; возвращается запись о смене — её
 * публикуют в журнал, чтобы все узнали сразу.
 */
export function rotateKeys(k: KeyPair, nextSeed: Uint8Array, o: { after?: Uint8Array | HashId; now?: Date } = {}): KeyRotation {
  if (nextSeed.length !== 32) throw new TypeError('секрет следующего набора — 32 байта');
  const m = material(nextSeed, k.root);
  if (hashId(m.pub) !== k.keyset.next) throw new Error('это не тот следующий набор, что объявлен: секрет не подходит');
  const next = typeof o.after === 'string' ? o.after : hashId(material(o.after ?? derivedNextSecret(nextSeed), k.root).pub);
  const keys: KeySet = { v: 1, sign: m.pub.sign, kem: m.pub.kem, next };
  const u = { v: 1 as const, did: k.did, n: k.gen + 1, prev: hashId(k.keyset as unknown as Json), keys, at: (o.now ?? new Date()).toISOString() };
  const rot: KeyRotation = { ...u, sig: toB64u(partsBytes(keys, m.sec, input(k.did, rotationBytes(u)))) };
  k.previous.push(k.secretKey);
  k.secretKey = nextSeed.slice();
  k.keyset = keys;
  k.gen = rot.n;
  k.rotations.push(rot);
  secrets.set(k, m.sec);
  learn(k.did, k.inception, k.rotations);
  return rot;
}

/** Проверить историю ключей: первый набор даёт did, каждая смена — на объявленный набор и подписана им. */
function historyErrors(did: Did, inception: KeySet, rotations: KeyRotation[]): { errors: string[]; keyset: KeySet } {
  if (keySetErrors(inception).length) return { errors: ['первый набор некорректен'], keyset: inception };
  if (didOf(inception) !== did) return { errors: ['первый набор не даёт этот did'], keyset: inception };
  let cur = inception;
  for (const [i, r] of rotations.entries()) {
    if (!r || r.v !== 1 || r.did !== did || r.n !== i + 1 || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at)) || typeof r.sig !== 'string') return { errors: [`смена ${i + 1}: поля`], keyset: cur };
    if (Object.keys(r).length !== 7) return { errors: [`смена ${i + 1}: лишние поля`], keyset: cur };
    if (keySetErrors(r.keys).length) return { errors: [`смена ${i + 1}: набор некорректен`], keyset: cur };
    if (r.prev !== hashId(cur as unknown as Json)) return { errors: [`смена ${i + 1}: prev не тот`], keyset: cur };
    if (hashId({ sign: r.keys.sign, kem: r.keys.kem } as unknown as Json) !== cur.next) return { errors: [`смена ${i + 1}: набор не тот, что был объявлен`], keyset: cur };
    if (i > 0 && Date.parse(r.at) < Date.parse(rotations[i - 1]!.at)) return { errors: [`смена ${i + 1}: раньше предыдущей`], keyset: cur };
    let sig: Uint8Array;
    try { sig = fromB64u(r.sig); } catch { return { errors: [`смена ${i + 1}: подпись`], keyset: cur }; }
    if (!verifyParts(r.keys, input(did, rotationBytes(r)), sig, 0)) return { errors: [`смена ${i + 1}: подпись не сходится`], keyset: cur };
    cur = r.keys;
  }
  return { errors: [], keyset: cur };
}

/** Проверить запись о смене ключей отдельно (например, из журнала): продолжает известную историю did. */
export function verifyRotation(r: unknown): { ok: true; rotation: KeyRotation } | { ok: false; errors: string[] } {
  const rot = r as KeyRotation;
  if (!rot || !isDid(rot.did)) return { ok: false, errors: ['смена ключей: did'] };
  const known = book.get(rot.did);
  if (!known) return { ok: false, errors: ['первый набор этого did неизвестен'] };
  const prior = known.rotations.slice(0, rot.n - 1);
  if (prior.length !== rot.n - 1) return { ok: false, errors: ['неизвестны прежние смены ключей'] };
  const h = historyErrors(rot.did, known.inception, [...prior, rot]);
  if (h.errors.length) return { ok: false, errors: h.errors };
  learn(rot.did, known.inception, [...prior, rot]);
  return { ok: true, rotation: rot };
}

export const generateKeyPair = (opts: { root?: boolean; next?: Uint8Array | HashId } = {}): KeyPair => keyPairFromSeed(crypto.getRandomValues(new Uint8Array(32)), opts);

function secretsOf(k: KeyPair): Secrets {
  let s = secrets.get(k);
  if (!s) { s = material(k.secretKey, k.root).sec; secrets.set(k, s); }
  return s;
}

export function isDid(s: unknown): s is Did {
  if (typeof s !== 'string' || !s.startsWith(DID_PREFIX)) return false;
  try { return base58.decode(s.slice(DID_PREFIX.length)).length === 32; } catch { return false; }
}

// --- набор ключей: проверка и известные наборы -------------------------------------------------

const B64U = /^[A-Za-z0-9_-]+$/;
const SIG_PK: Record<SigAlg, number> = { 'ed25519': 32, 'ml-dsa-87': 2592, 'slh-dsa-sha2-256f': 64 };
const KEM_PK: Record<KemAlg, number> = { 'x25519': 32, 'ml-kem-1024': 1568 };

/** Ошибки набора: обязательны Ed25519 + ML-DSA-87 и X25519 + ML-KEM-1024, порядок как в SIG_ALGS / KEM_ALGS. */
export function keySetErrors(raw: unknown): string[] {
  const ks = raw as KeySet;
  if (!ks || typeof ks !== 'object' || ks.v !== 1 || !Array.isArray(ks.sign) || !Array.isArray(ks.kem) || typeof ks.next !== 'string') return ['набор ключей: { v: 1, sign, kem, next }'];
  if (Object.keys(ks).length !== 4) return ['набор ключей: лишние поля'];
  const check = <A extends string>(list: PublicKey<A>[], algs: readonly A[], len: Record<A, number>, need: A[]) => {
    const names = list.map(k => k?.alg);
    if (names.some(a => !algs.includes(a))) return ['набор ключей: неизвестный алгоритм'];
    if (new Set(names).size !== names.length || names.join() !== algs.filter(a => names.includes(a)).join()) return ['набор ключей: порядок алгоритмов'];
    if (!need.every(a => names.includes(a))) return [`набор ключей: обязательны ${need.join(' + ')}`];
    for (const k of list) {
      if (Object.keys(k).length !== 2 || typeof k.pk !== 'string' || !B64U.test(k.pk)) return ['набор ключей: ключ { alg, pk }'];
      try { if (fromB64u(k.pk).length !== len[k.alg]) return [`набор ключей: длина ключа ${k.alg}`]; } catch { return ['набор ключей: pk не base64url']; }
    }
    return [];
  };
  return [...check(ks.sign, SIG_ALGS, SIG_PK, ['ed25519', 'ml-dsa-87']), ...check(ks.kem, KEM_ALGS, KEM_PK, ['x25519', 'ml-kem-1024'])];
}

export const isRootKeySet = (ks: KeySet) => ks.sign.some(k => k.alg === 'slh-dsa-sha2-256f');

// Наборы, увиденные в проверенных подписях и созданных ключах: первый набор (его хеш — did), смены и нынешний набор.
// Узнали о смене — с этой минуты подписи прежним набором, сделанные позже смены, не принимаются.
interface Known { inception: KeySet; rotations: KeyRotation[]; keyset: KeySet }
const book = new Map<Did, Known>();
function learn(did: Did, inception: KeySet, rotations: KeyRotation[]) {
  const k = book.get(did);
  if (k && k.rotations.length >= rotations.length) return;
  book.set(did, { inception, rotations: rotations.slice(), keyset: rotations.at(-1)?.keys ?? inception });
}
/** Нынешний набор ключей участника, если он уже встречался (в любой его проверенной подписи). */
export const keySetOf = (did: Did): KeySet | undefined => book.get(did)?.keyset;
/** Номер последнего известного набора участника (0 — ключи не менялись или о смене не знаем). */
export const knownGen = (did: Did): number => book.get(did)?.rotations.length ?? 0;
/** Известные смены ключей участника — их можно передать другим (карточка участника). */
export const rotationsOf = (did: Did): KeyRotation[] => book.get(did)?.rotations.slice() ?? [];
/** Когда набор gen был сменён следующим (null — не сменён или о смене не знаем). */
export const supersededAt = (did: Did, gen: number): string | null => book.get(did)?.rotations[gen]?.at ?? null;
/** Забыть, что знали о ключах участника (очистка кэша; в тестах — «проверяющий, который его не видел»). */
export function forgetKeySet(did: Did) { book.delete(did); for (const k of [...verified.keys()]) if (k.startsWith(did + '|')) verified.delete(k); canonOf.delete(did); }
/** Запомнить набор, полученный иначе (например, из карточки участника). Возвращает его did. */
export function rememberKeySet(ks: KeySet): Did {
  const e = keySetErrors(ks);
  if (e.length) throw new TypeError(e.join('; '));
  const did = didOf(ks);
  if (!book.has(did)) book.set(did, { inception: ks, rotations: [], keyset: ks });
  return did;
}

// --- подпись -----------------------------------------------------------------------------------

// Байты подписи: 'AXS1' ‖ u32 длина ‖ канонический набор ключей ‖ (u32 длина ‖ подпись) по каждому ключу набора.
// После смены ключей — 'AXS2' ‖ u32 длина ‖ канонический { inception, rotations } ‖ подписи нынешним набором: подпись
// сама доказывает, что нынешний набор — от этого did, проверяющему не нужно ничего спрашивать.
const MAGIC = utf8('AXS1');
const MAGIC2 = utf8('AXS2');
const SIG_DOMAIN = utf8('accord/sig/v1\n');
const MAX_SIG = 256 * 1024;
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const input = (did: Did, msg: Uint8Array) => concat(SIG_DOMAIN, utf8(did), utf8('\n'), msg);

function partsBytes(ks: KeySet, s: Secrets, m: Uint8Array): Uint8Array {
  const parts = ks.sign.map(k => {
    switch (k.alg) {
      case 'ed25519': return ed25519.sign(m, s.ed);
      case 'ml-dsa-87': return ml_dsa87.sign(m, s.dsa);
      case 'slh-dsa-sha2-256f': return slh_dsa_sha2_256f.sign(m, s.slh!);
    }
  });
  return concat(...parts.flatMap(p => [u32(p.length), p]));
}

/** Подписи всеми ключами набора с позиции off до конца байтов; лишних байтов нет. */
function verifyParts(ks: KeySet, m: Uint8Array, sig: Uint8Array, off: number): boolean {
  try {
    const dv = new DataView(sig.buffer, sig.byteOffset, sig.byteLength);
    for (const k of ks.sign) {
      const n = dv.getUint32(off); off += 4;
      if (off + n > sig.length) return false;
      const p = sig.subarray(off, off + n), pk = fromB64u(k.pk); off += n;
      const ok = k.alg === 'ed25519' ? ed25519.verify(p, m, pk)
        : k.alg === 'ml-dsa-87' ? ml_dsa87.verify(p, m, pk)
        : slh_dsa_sha2_256f.verify(p, m, pk);
      if (!ok) return false;
    }
    return off === sig.length;
  } catch { return false; }
}

/** Подписать байты всеми ключами нынешнего набора. Первый аргумент — пара ключей целиком. */
export function signBytes(keys: KeyPair, msg: Uint8Array): Uint8Array {
  const parts = partsBytes(keys.keyset, secretsOf(keys), input(keys.did, msg));
  if (keys.gen === 0) { const ks = canonicalBytes(keys.keyset); return concat(MAGIC, u32(ks.length), ks, parts); }
  const h = canonicalBytes({ inception: keys.inception, rotations: keys.rotations } as unknown as Json);
  return concat(MAGIC2, u32(h.length), h, parts);
}

/** Время каждой смены из истории в подписи (пусто — первый набор; null — не подпись). Саму подпись не проверяет. */
export function sigRotationTimes(sig: Uint8Array): string[] | null {
  try {
    if (sig.length < 8) return null;
    const tag = new TextDecoder().decode(sig.subarray(0, 4));
    if (tag === 'AXS1') return [];
    if (tag !== 'AXS2') return null;
    const n = new DataView(sig.buffer, sig.byteOffset, sig.byteLength).getUint32(4);
    return (JSON.parse(new TextDecoder().decode(sig.subarray(8, 8 + n))) as { rotations: { at: string }[] }).rotations.map(r => r.at);
  } catch { return null; }
}

/** Номер набора, которым сделана подпись (0 — первый набор; null — не подпись). Саму подпись не проверяет. */
export function sigGen(sig: Uint8Array): number | null {
  try {
    if (sig.length < 8) return null;
    const tag = new TextDecoder().decode(sig.subarray(0, 4));
    if (tag === 'AXS1') return 0;
    if (tag !== 'AXS2') return null;
    const n = new DataView(sig.buffer, sig.byteOffset, sig.byteLength).getUint32(4);
    return (JSON.parse(new TextDecoder().decode(sig.subarray(8, 8 + n))) as { rotations: unknown[] }).rotations.length;
  } catch { return null; }
}

const canonOf = new Map<Did, Uint8Array>();
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// Повторная проверка тех же байтов (сеть проверяет одну транзакцию у каждого узла и при каждом блоке) — из памяти.
const verified = new Map<string, number>();
const VERIFIED_MAX = 20_000;
// Проверенные истории ключей (байты → набор и номер) — чтобы не проверять смены заново в каждой подписи.
const histories = new Map<string, { keyset: KeySet; gen: number }>();

export interface VerifyBytesOptions {
  /** Сообщение живое (конверт): подпись прежним набором после известной смены не принимается. */
  live?: boolean;
  /** Время, которым подписант пометил объект: подпись набором, сменённым до этого времени, не принимается. */
  at?: string;
  /**
   * Свой учёт смен вместо памяти процесса (сеть: смены, записанные в её состоянии, одинаковы у всех узлов).
   * gen — номер последнего набора, который знает проверяющий; supersededAt(n) — когда набор n сменён.
   */
  history?: { gen: number; supersededAt(n: number): string | null };
}

/**
 * Подпись от did: набор в подписи — от этого did (сам его хеш или по истории смен), и сходятся подписи всех его
 * ключей. Подпись прежним набором верна для того, что подписано до смены (история не теряется); после смены — нет.
 */
export function verifyBytes(signer: Did, sig: Uint8Array, msg: Uint8Array, opts: VerifyBytesOptions = {}): boolean {
  const gen = sigCheck(signer, sig, msg);
  if (gen === null) return false;
  if (opts.live && gen < (opts.history ? opts.history.gen : knownGen(signer))) return false;
  const until = opts.history ? opts.history.supersededAt(gen) : supersededAt(signer, gen);
  if (until !== null && opts.at !== undefined && !(Date.parse(opts.at) < Date.parse(until))) return false;
  return true;
}

function sigCheck(signer: Did, sig: Uint8Array, msg: Uint8Array): number | null {
  try {
    if (!isDid(signer) || sig.length > MAX_SIG || sig.length < 8) return null;
    const memo = signer + '|' + toHex(sha256(concat(utf8(signer), u32(sig.length), sig, msg)));
    const seen = verified.get(memo);
    if (seen !== undefined) return seen;
    const v2 = sig.subarray(0, 4).every((x, i) => x === MAGIC2[i]);
    if (!v2 && !sig.subarray(0, 4).every((x, i) => x === MAGIC[i])) return null;
    const dv = new DataView(sig.buffer, sig.byteOffset, sig.byteLength);
    const n = dv.getUint32(4);
    if (8 + n > sig.length) return null;
    const head = sig.subarray(8, 8 + n);
    let ks: KeySet, gen = 0;
    if (!v2) {
      const known = canonOf.get(signer), k = book.get(signer);
      if (known && k && sameBytes(known, head)) ks = k.inception;
      else {
        // набор встречен впервые: разобрать, проверить и сверить с did
        ks = JSON.parse(new TextDecoder().decode(head)) as KeySet;
        if (keySetErrors(ks).length) return null;
        if (!sameBytes(canonicalBytes(ks), head) || !sameBytes(sha256(head), base58.decode(signer.slice(DID_PREFIX.length)))) return null;
        canonOf.set(signer, head.slice());
      }
    } else {
      const hk = signer + '|' + toHex(sha256(head));
      let h = histories.get(hk);
      if (!h) {
        const raw = JSON.parse(new TextDecoder().decode(head)) as { inception: KeySet; rotations: KeyRotation[] };
        if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 2 || !Array.isArray(raw.rotations) || raw.rotations.length === 0) return null;
        if (!sameBytes(canonicalBytes(raw as unknown as Json), head)) return null;
        const r = historyErrors(signer, raw.inception, raw.rotations);
        if (r.errors.length) return null;
        h = { keyset: r.keyset, gen: raw.rotations.length };
        histories.set(hk, h);
        learn(signer, raw.inception, raw.rotations);
      }
      ks = h.keyset; gen = h.gen;
    }
    if (!verifyParts(ks, input(signer, msg), sig, 8 + n)) return null;
    if (!book.has(signer)) book.set(signer, { inception: ks, rotations: [], keyset: ks });
    if (verified.size >= VERIFIED_MAX) verified.delete(verified.keys().next().value!);
    verified.set(memo, gen);
    return gen;
  } catch {
    return null;
  }
}

// --- согласование ключа для шифрования -----------------------------------------------------------

/** Гибридное согласование: X25519 и ML-KEM-1024, общий секрет — из обоих. epk и kct передаются получателю. */
export interface KemCapsule { epk: string; kct: string }

const kemKey = (xs: Uint8Array, ks: Uint8Array, epk: Uint8Array, kct: Uint8Array, to: Did, info: string) =>
  hkdf(sha256, concat(xs, ks), concat(epk, kct, utf8(to)), utf8('accord/kem/v1 ' + info), 32);

/** Секрет для получателя. Его набор ключей должен быть известен (встречался в его подписи). */
export function kemEncap(to: Did, info: string): { capsule: KemCapsule; key: Uint8Array } {
  const ks = keySetOf(to);
  if (!ks) throw new Error(`ключи шифрования ${to} неизвестны: нужна хотя бы одна его подписанная запись или карточка`);
  const xpk = fromB64u(ks.kem.find(k => k.alg === 'x25519')!.pk), kpk = fromB64u(ks.kem.find(k => k.alg === 'ml-kem-1024')!.pk);
  const esk = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(esk);
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(kpk);
  return { capsule: { epk: toB64u(epk), kct: toB64u(cipherText) }, key: kemKey(x25519.getSharedSecret(esk, xpk), sharedSecret, epk, cipherText, to, info) };
}

/** Тот же секрет у получателя для каждого его набора — нынешнего и прежних (данные могли запечатать до смены ключей). */
export function kemDecapAll(keys: KeyPair, c: KemCapsule, info: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const s of [secretsOf(keys), ...keys.previous.slice().reverse().map(p => material(p, keys.root).sec)]) {
    try { const epk = fromB64u(c.epk), kct = fromB64u(c.kct); out.push(kemKey(x25519.getSharedSecret(s.x, epk), ml_kem1024.decapsulate(kct, s.kem), epk, kct, keys.did, info)); } catch { /* не этот набор */ }
  }
  return out;
}

/** Тот же секрет у получателя. */
export function kemDecap(keys: KeyPair, c: KemCapsule, info: string): Uint8Array {
  const s = secretsOf(keys), epk = fromB64u(c.epk), kct = fromB64u(c.kct);
  return kemKey(x25519.getSharedSecret(s.x, epk), ml_kem1024.decapsulate(kct, s.kem), epk, kct, keys.did, info);
}
