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
import { canonicalBytes, hashId, type HashId } from './canonical.ts';

/** Идентификатор участника: did:aox:z + base58btc(SHA-256(канонический набор ключей)). */
export type Did = `did:aox:z${string}`;
const DID_PREFIX = 'did:aox:z';

/** Алгоритмы подписи: каждый ключ набора подписывает каждое сообщение. */
export const SIG_ALGS = ['ed25519', 'ml-dsa-87', 'slh-dsa-sha2-256f'] as const;
/** Алгоритмы согласования ключа для шифрования: общий секрет — из обоих. */
export const KEM_ALGS = ['x25519', 'ml-kem-1024'] as const;
export type SigAlg = typeof SIG_ALGS[number];
export type KemAlg = typeof KEM_ALGS[number];

export interface PublicKey<A extends string = string> { alg: A; pk: string } // pk — base64url
/** Набор открытых ключей. next — хеш открытых ключей следующего набора (заранее объявленная смена ключей). */
export interface KeySet { v: 1; sign: PublicKey<SigAlg>[]; kem: PublicKey<KemAlg>[]; next: HashId }

/** Пара ключей участника. secretKey — главный секрет (32 байта), из него выводятся все ключи набора. */
export interface KeyPair {
  did: Did;
  keyset: KeySet;
  secretKey: Uint8Array;
  /** корневой набор: с SLH-DSA (аккредиторы, эмитенты — то, что живёт десятилетиями) */
  root: boolean;
}

interface Secrets { ed: Uint8Array; dsa: Uint8Array; slh?: Uint8Array; x: Uint8Array; kem: Uint8Array }
const secrets = new WeakMap<KeyPair, Secrets>();

const derive = (seed: Uint8Array, label: string, n: number) => hkdf(sha256, seed, undefined, utf8('aox/key/v1 ' + label), n);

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

export function keyPairFromSeed(seed: Uint8Array, opts: { root?: boolean } = {}): KeyPair {
  if (seed.length !== 32) throw new TypeError('seed должен быть 32 байта');
  const root = !!opts.root;
  const now = material(seed, root);
  // следующий набор выводится из того же секрета: его открытые ключи до смены нигде не показаны
  const next = material(derive(seed, 'next', 32), root).pub;
  const keyset: KeySet = { v: 1, sign: now.pub.sign, kem: now.pub.kem, next: hashId(next) };
  const k: KeyPair = { did: didOf(keyset), keyset, secretKey: seed.slice(), root };
  secrets.set(k, now.sec);
  book.set(k.did, keyset);
  return k;
}

export const generateKeyPair = (opts: { root?: boolean } = {}): KeyPair => keyPairFromSeed(crypto.getRandomValues(new Uint8Array(32)), opts);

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

// Наборы, увиденные в проверенных подписях и созданных ключах. did — хеш набора, подменить набор нельзя.
const book = new Map<Did, KeySet>();
/** Набор ключей участника, если он уже встречался (в любой его проверенной подписи). */
export const keySetOf = (did: Did): KeySet | undefined => book.get(did);
/** Запомнить набор, полученный иначе (например, из карточки участника). Возвращает его did. */
export function rememberKeySet(ks: KeySet): Did {
  const e = keySetErrors(ks);
  if (e.length) throw new TypeError(e.join('; '));
  const did = didOf(ks);
  book.set(did, ks);
  return did;
}

// --- подпись -----------------------------------------------------------------------------------

// Байты подписи: 'AXS1' ‖ u32 длина ‖ канонический набор ключей ‖ (u32 длина ‖ подпись) по каждому ключу набора.
const MAGIC = utf8('AXS1');
const SIG_DOMAIN = utf8('aox/sig/v1\n');
const MAX_SIG = 256 * 1024;
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const input = (did: Did, msg: Uint8Array) => concat(SIG_DOMAIN, utf8(did), utf8('\n'), msg);

/** Подписать байты всеми ключами набора. Первый аргумент — пара ключей целиком. */
export function signBytes(keys: KeyPair, msg: Uint8Array): Uint8Array {
  const s = secretsOf(keys), m = input(keys.did, msg);
  const parts = keys.keyset.sign.map(k => {
    switch (k.alg) {
      case 'ed25519': return ed25519.sign(m, s.ed);
      case 'ml-dsa-87': return ml_dsa87.sign(m, s.dsa);
      case 'slh-dsa-sha2-256f': return slh_dsa_sha2_256f.sign(m, s.slh!);
    }
  });
  const ks = canonicalBytes(keys.keyset);
  return concat(MAGIC, u32(ks.length), ks, ...parts.flatMap(p => [u32(p.length), p]));
}

const canonOf = new Map<Did, Uint8Array>();
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// Повторная проверка тех же байтов (сеть проверяет одну транзакцию у каждого узла и при каждом блоке) — из памяти.
const verified = new Map<string, true>();
const VERIFIED_MAX = 20_000;

/** Подпись от did: набор в подписи даёт этот did, и сходятся подписи всех его ключей. */
export function verifyBytes(signer: Did, sig: Uint8Array, msg: Uint8Array): boolean {
  try {
    if (!isDid(signer) || sig.length > MAX_SIG || sig.length < 8) return false;
    const memo = toHex(sha256(concat(utf8(signer), u32(sig.length), sig, msg)));
    if (verified.has(memo)) return true;
    for (let i = 0; i < 4; i++) if (sig[i] !== MAGIC[i]) return false;
    const dv = new DataView(sig.buffer, sig.byteOffset, sig.byteLength);
    let off = 4;
    const take = () => { const n = dv.getUint32(off); off += 4; if (off + n > sig.length) throw new RangeError(); const b = sig.subarray(off, off + n); off += n; return b; };
    const ksBytes = take();
    let ks = book.get(signer);
    const known = canonOf.get(signer);
    if (!known || !sameBytes(known, ksBytes)) {
      // набор встречен впервые: разобрать, проверить и сверить с did
      ks = JSON.parse(new TextDecoder().decode(ksBytes)) as KeySet;
      if (keySetErrors(ks).length) return false;
      if (!sameBytes(canonicalBytes(ks), ksBytes) || !sameBytes(sha256(ksBytes), base58.decode(signer.slice(DID_PREFIX.length)))) return false;
      canonOf.set(signer, ksBytes.slice());
    }
    if (!ks) return false;
    const m = input(signer, msg);
    for (const k of ks.sign) {
      const p = take(), pk = fromB64u(k.pk);
      const ok = k.alg === 'ed25519' ? ed25519.verify(p, m, pk)
        : k.alg === 'ml-dsa-87' ? ml_dsa87.verify(p, m, pk)
        : slh_dsa_sha2_256f.verify(p, m, pk);
      if (!ok) return false;
    }
    if (off !== sig.length) return false;
    book.set(signer, ks);
    if (verified.size >= VERIFIED_MAX) verified.delete(verified.keys().next().value!);
    verified.set(memo, true);
    return true;
  } catch {
    return false;
  }
}

// --- согласование ключа для шифрования -----------------------------------------------------------

/** Гибридное согласование: X25519 и ML-KEM-1024, общий секрет — из обоих. epk и kct передаются получателю. */
export interface KemCapsule { epk: string; kct: string }

const kemKey = (xs: Uint8Array, ks: Uint8Array, epk: Uint8Array, kct: Uint8Array, to: Did, info: string) =>
  hkdf(sha256, concat(xs, ks), concat(epk, kct, utf8(to)), utf8('aox/kem/v1 ' + info), 32);

/** Секрет для получателя. Его набор ключей должен быть известен (встречался в его подписи). */
export function kemEncap(to: Did, info: string): { capsule: KemCapsule; key: Uint8Array } {
  const ks = book.get(to);
  if (!ks) throw new Error(`ключи шифрования ${to} неизвестны: нужна хотя бы одна его подписанная запись или карточка`);
  const xpk = fromB64u(ks.kem.find(k => k.alg === 'x25519')!.pk), kpk = fromB64u(ks.kem.find(k => k.alg === 'ml-kem-1024')!.pk);
  const esk = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(esk);
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(kpk);
  return { capsule: { epk: toB64u(epk), kct: toB64u(cipherText) }, key: kemKey(x25519.getSharedSecret(esk, xpk), sharedSecret, epk, cipherText, to, info) };
}

/** Тот же секрет у получателя. */
export function kemDecap(keys: KeyPair, c: KemCapsule, info: string): Uint8Array {
  const s = secretsOf(keys), epk = fromB64u(c.epk), kct = fromB64u(c.kct);
  return kemKey(x25519.getSharedSecret(s.x, epk), ml_kem1024.decapsulate(kct, s.kem), epk, kct, keys.did, info);
}
