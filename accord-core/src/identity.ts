// Identity and keys. spec: 01; ADR 0019, 0115
// A participant is a key set: classical (Ed25519, X25519) and post-quantum (ML-DSA-87, ML-KEM-1024), and for root
// participants also SLH-DSA. The did is the hash of the set; every signature carries the whole set and signatures by
// ALL its keys. If one algorithm is broken, the others keep the signature safe. A new algorithm is a new name in the
// set, without a fork.
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_256f } from '@noble/post-quantum/slh-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { slhSignApart } from './slh.ts';
import { nativeDsa, nativeKem, nativeX25519 } from './native.ts';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58 } from '@scure/base';
import { concat, fromB64u, toB64u, toHex, utf8 } from './bytes.ts';
import { canonicalBytes, hashId, HASH_ID_RE, type HashId, type Json } from './canonical.ts';
import { otsPublic, otsRecover, otsSign } from './ots.ts';
import { parseTime } from './time.ts';

/** Participant identifier: did:accord:z + base58btc(SHA-256(canonical head of the first key set)). */
export type Did = `did:accord:z${string}`;
const DID_PREFIX = 'did:accord:z';

/** Signature algorithms: every key of the set signs every message. */
export const SIG_ALGS = ['ed25519', 'ml-dsa-87', 'slh-dsa-sha2-256f'] as const;
/** Key agreement algorithms for encryption: the shared secret comes from both. */
export const KEM_ALGS = ['x25519', 'ml-kem-1024'] as const;
export type SigAlg = typeof SIG_ALGS[number];
export type KemAlg = typeof KEM_ALGS[number];

export interface PublicKey<A extends string = string> { alg: A; pk: string } // pk — base64url
/** Set of public keys. next — commitment to the next set (key rotation announced in advance), NO_NEXT — there will be none. */
export interface KeySet { v: 1; sign: PublicKey<SigAlg>[]; kem: PublicKey<KemAlg>[]; next: HashId }
/** Head of a key set: the keys by their hash. The did is the hash of the head of the first set. */
export interface KeySetHead { v: 1; keys: HashId; next: HashId }

/**
 * Key rotation (spec 01 §Key rotation): the new set (by the hash of its keys) that gives, together with the one-time key, the
 * commitment announced in next of the previous one. sig — a one-time signature (ots.ts): only whoever has the next-key secret can
 * make it, and the secret is destroyed after it. n — number of the new set (the first is 0), prev — hashId of the previous
 * rotation (of the first set's head for the first one), at — when rotated in the owner's words. leaked — the owner says that the
 * previous secrets may be in someone else's hands: what they signed counts only if its time is established by someone else.
 */
export interface KeyRotation { v: 1; did: Did; n: number; prev: HashId; keys: HashId; next: HashId; at: string; leaked: boolean; sig: string }
export const rotationId = (r: KeyRotation): HashId => hashId(r as unknown as Json);
/** next of a set that cannot be rotated: one-time keys and participants created without a next-key secret. */
export const NO_NEXT = `sha256:${'0'.repeat(64)}` as HashId;

/**
 * A participant's key pair. secretKey — the secret of the current set (32 bytes), all its keys are derived from it.
 * After key rotation the object changes in place (same did), so everyone holding a reference already signs with the new
 * set.
 */
export interface KeyPair {
  did: Did;
  keyset: KeySet;
  secretKey: Uint8Array;
  /** root set: with SLH-DSA (accreditors, issuers — what lives for decades) */
  root: boolean;
  /** number of the current set: 0 — the first, grows with every rotation */
  gen: number;
  /** head of the first set: its hash is the did */
  inception: KeySetHead;
  /** key rotations in order, from the first set to the current one */
  rotations: KeyRotation[];
  /** secrets of the previous sets — to open data sealed for them earlier */
  previous: Uint8Array[];
  /** secret of the first set: what must not change with key rotation is derived from it (the wallet address) */
  origin: Uint8Array;
}

interface Secrets { ed: Uint8Array; dsa: Uint8Array; slh?: Uint8Array; x: Uint8Array; kem: Uint8Array;
  /** What the platform's own cryptography makes its keys from. */ dsaSeed: Uint8Array; kemSeed: Uint8Array; sign?: ((m: Uint8Array) => Uint8Array) | null }
const secrets = new WeakMap<KeyPair, Secrets>();

const derive = (seed: Uint8Array, label: string, n: number) => hkdf(sha256, seed, undefined, utf8('accord/key/v1 ' + label), n);

function material(seed: Uint8Array, root: boolean) {
  const edSk = derive(seed, 'ed25519', 32);
  const dsaSeed = derive(seed, 'ml-dsa-87', 32), kemSeed = derive(seed, 'ml-kem-1024', 64);
  const dsa = ml_dsa87.keygen(dsaSeed.slice());
  const slh = root ? slh_dsa_sha2_256f.keygen(derive(seed, 'slh-dsa-sha2-256f', 96)) : null;
  const xSk = derive(seed, 'x25519', 32);
  const kem = ml_kem1024.keygen(kemSeed.slice());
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
  return { pub, sec: { ed: edSk, dsa: dsa.secretKey, ...(slh ? { slh: slh.secretKey } : {}), x: xSk, kem: kem.secretKey, dsaSeed, kemSeed } as Secrets };
}

/** Hash of the set's keys. */
const keysHash = (ks: Pick<KeySet, 'sign' | 'kem'>): HashId => hashId({ sign: ks.sign, kem: ks.kem } as unknown as Json);
export const headOf = (ks: KeySet): KeySetHead => ({ v: 1, keys: keysHash(ks), next: ks.next });
const didOfHead = (h: KeySetHead): Did => `${DID_PREFIX}${base58.encode(sha256(canonicalBytes(h as unknown as Json)))}`;
/** did of a (first) key set. */
export const didOf = (ks: KeySet): Did => didOfHead(headOf(ks));

// The next-key secret gives two independent secrets: of the set itself and of the one-time key that signs the rotation to it.
// After the rotation only the first is kept: whoever steals the working keys can neither rotate them nor redo the rotation.
const setSecret = (next: Uint8Array) => derive(next, 'set', 32);
const otsSecret = (next: Uint8Array) => derive(next, 'rotation', 32);
const commitment = (keys: HashId, ots: Uint8Array): HashId => hashId({ keys, ots: toB64u(ots) });

/** Commitment to the next set from the next-key secret — what is announced in next. */
export const nextCommitment = (nextSecret: Uint8Array, opts: { root?: boolean } = {}): HashId =>
  commitment(keysHash(material(setSecret(nextSecret), !!opts.root).pub), otsPublic(otsSecret(nextSecret)));

/**
 * Key pair from a secret. next — the next-key secret, created separately (or its commitment if the secret itself is kept in
 * another place). Without next the keys cannot be rotated: it is never derived from the seed, otherwise whoever stole the seed
 * would rotate the keys in the owner's place.
 */
export function keyPairFromSeed(seed: Uint8Array, opts: { root?: boolean; next?: Uint8Array | HashId } = {}): KeyPair {
  if (seed.length !== 32) throw new TypeError('seed must be 32 bytes');
  const root = !!opts.root;
  const now = material(seed, root);
  // the public keys of the next set are shown nowhere before the rotation — only the commitment
  const next = opts.next === undefined ? NO_NEXT : typeof opts.next === 'string' ? opts.next : nextCommitment(opts.next, { root });
  const keyset: KeySet = { v: 1, sign: now.pub.sign, kem: now.pub.kem, next };
  const k: KeyPair = { did: didOf(keyset), keyset, secretKey: seed.slice(), root, gen: 0, inception: headOf(keyset), rotations: [], previous: [], origin: seed.slice() };
  secrets.set(k, now.sec);
  learn(k.did, [], keyset);
  return k;
}

/**
 * Restore a pair after key rotations: secret of the current set, hash of the next one, the first set and the rotations,
 * secrets of the previous ones. The rotations are verified; the current set must be the last of them.
 */
export function keyPairFromHistory(input: { seed: Uint8Array; root?: boolean; next: HashId; inception: KeySetHead; rotations: KeyRotation[]; previous: Uint8Array[] }): KeyPair {
  const root = !!input.root, did = didOfHead(input.inception);
  const h = historyErrors(did, input.inception, input.rotations);
  if (h.error) throw new Error(`key history: ${h.error}`);
  const now = material(input.seed, root);
  const keyset: KeySet = { v: 1, sign: now.pub.sign, kem: now.pub.kem, next: input.next };
  if (keysHash(keyset) !== h.head.keys || keyset.next !== h.head.next) throw new Error('the secret is not from the last set in the history');
  const k: KeyPair = { did, keyset, secretKey: input.seed.slice(), root, gen: input.rotations.length, inception: input.inception, rotations: input.rotations.slice(),
    previous: input.previous.map(p => p.slice()), origin: (input.previous[0] ?? input.seed).slice() };
  secrets.set(k, now.sec);
  learn(did, input.rotations, keyset);
  return k;
}

const ROT_DOMAIN = utf8('accord/keys/v1\n');
const rotationBytes = (r: Omit<KeyRotation, 'sig'>) =>
  concat(ROT_DOMAIN, canonicalBytes({ v: r.v, did: r.did, n: r.n, prev: r.prev, keys: r.keys, next: r.next, at: r.at, leaked: r.leaked }));

/**
 * Rotate the keys to the announced set. nextSecret — the next-key secret; after — the secret for the rotation after it (or its
 * commitment); without it this set is the last. leaked — the current secrets may have been stolen. The pair changes in place; the
 * rotation record is returned — it is published in the journal and announced to the network. nextSecret MUST be destroyed
 * afterwards: a one-time key signs once.
 */
export function rotateKeys(k: KeyPair, nextSecret: Uint8Array, o: { after?: Uint8Array | HashId; now?: Date; leaked?: boolean } = {}): KeyRotation {
  if (nextSecret.length !== 32) throw new TypeError('the next-key secret must be 32 bytes');
  if (k.keyset.next !== nextCommitment(nextSecret, { root: k.root })) throw new Error('this is not the announced next set: the secret does not fit');
  const seed = setSecret(nextSecret), m = material(seed, k.root);
  const next = o.after === undefined ? NO_NEXT : typeof o.after === 'string' ? o.after : nextCommitment(o.after, { root: k.root });
  const keys: KeySet = { v: 1, sign: m.pub.sign, kem: m.pub.kem, next };
  const last = k.rotations.at(-1);
  const u = { v: 1 as const, did: k.did, n: k.gen + 1, prev: last ? rotationId(last) : hashId(k.inception as unknown as Json), keys: keysHash(keys), next, at: (o.now ?? new Date()).toISOString(), leaked: !!o.leaked };
  const rot: KeyRotation = { ...u, sig: toB64u(otsSign(otsSecret(nextSecret), rotationBytes(u))) };
  k.previous.push(k.secretKey);
  k.secretKey = seed;
  k.keyset = keys;
  k.gen = rot.n;
  k.rotations.push(rot);
  secrets.set(k, m.sec);
  learn(k.did, k.rotations, keys);
  return rot;
}

/** Verify a key history: the first set gives the did, each rotation leads to the announced set. */
function historyErrors(did: Did, inception: KeySetHead, rotations: KeyRotation[]): { error: string | null; head: { keys: HashId; next: HashId } } {
  let head: { keys: HashId; next: HashId } = inception;
  const bad = (error: string) => ({ error, head });
  if (!inception || typeof inception !== 'object' || Object.keys(inception).length !== 3 || inception.v !== 1 || !HASH_ID_RE.test(inception.keys) || !HASH_ID_RE.test(inception.next)) return bad('the first set is invalid');
  if (didOfHead(inception) !== did) return bad('the first set does not give this did');
  let prev = hashId(inception as unknown as Json), at = -Infinity;
  for (const [i, r] of rotations.entries()) {
    const e = rotationErrors(did, r, { n: i + 1, prev, next: head.next, at });
    if (e) return bad(`rotation ${i + 1}: ${e}`);
    head = r; prev = rotationId(r); at = parseTime(r.at)!;
  }
  return { error: null, head };
}
function rotationErrors(did: Did, r: KeyRotation, want: { n: number; prev: HashId; next: HashId; at: number }): string | null {
  if (!r || typeof r !== 'object' || Object.keys(r).length !== 9 || r.v !== 1 || r.did !== did || r.n !== want.n || typeof r.leaked !== 'boolean' || typeof r.sig !== 'string'
    || typeof r.keys !== 'string' || !HASH_ID_RE.test(r.keys) || typeof r.next !== 'string' || !HASH_ID_RE.test(r.next)) return 'fields';
  if (r.prev !== want.prev) return 'wrong prev';
  const at = parseTime(r.at);
  if (at === null || at < want.at) return 'time';
  let pub: Uint8Array | null;
  try { pub = otsRecover(fromB64u(r.sig), rotationBytes(r)); } catch { return 'signature'; }
  return pub && commitment(r.keys, pub) === want.next ? null : 'the set is not the announced one or the signature does not match';
}

/** Verify a rotation record on its own (from a journal): it continues the known history of the did. */
export function verifyRotation(r: unknown): { ok: true; rotation: KeyRotation } | { ok: false; errors: string[] } {
  const rot = r as KeyRotation;
  if (!rot || typeof rot !== 'object' || !isDid(rot.did) || !Number.isSafeInteger(rot.n)) return { ok: false, errors: ['key rotation: did'] };
  const known = book.get(rot.did);
  if (!known) return { ok: false, errors: ['the keys of this did are unknown'] };
  const have = known.rotations[rot.n - 1];
  if (have) return rotationId(have) === rotationId(rot) ? { ok: true, rotation: have } : { ok: false, errors: ['another rotation with this number is known: the key history has forked'] };
  return { ok: false, errors: ['the rotation is not in the history shown by the signatures of this did'] };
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

// --- key set: verification and known sets -------------------------------------------------

const B64U = /^[A-Za-z0-9_-]+$/;
const SIG_PK: Record<SigAlg, number> = { 'ed25519': 32, 'ml-dsa-87': 2592, 'slh-dsa-sha2-256f': 64 };
const KEM_PK: Record<KemAlg, number> = { 'x25519': 32, 'ml-kem-1024': 1568 };

/** Set errors: Ed25519 + ML-DSA-87 and X25519 + ML-KEM-1024 are mandatory, order as in SIG_ALGS / KEM_ALGS. */
export function keySetErrors(raw: unknown): string[] {
  const ks = raw as KeySet;
  if (!ks || typeof ks !== 'object' || ks.v !== 1 || !Array.isArray(ks.sign) || !Array.isArray(ks.kem) || typeof ks.next !== 'string') return ['key set: { v: 1, sign, kem, next }'];
  if (Object.keys(ks).length !== 4) return ['key set: extra fields'];
  const check = <A extends string>(list: PublicKey<A>[], algs: readonly A[], len: Record<A, number>, need: A[]) => {
    const names = list.map(k => k?.alg);
    if (names.some(a => !algs.includes(a))) return ['key set: unknown algorithm'];
    if (new Set(names).size !== names.length || names.join() !== algs.filter(a => names.includes(a)).join()) return ['key set: order of algorithms'];
    if (!need.every(a => names.includes(a))) return [`key set: required: ${need.join(' + ')}`];
    for (const k of list) {
      if (Object.keys(k).length !== 2 || typeof k.pk !== 'string' || !B64U.test(k.pk)) return ['key set: key { alg, pk }'];
      try { if (fromB64u(k.pk).length !== len[k.alg]) return [`key set: key length ${k.alg}`]; } catch { return ['key set: pk is not base64url']; }
    }
    return [];
  };
  return [...check(ks.sign, SIG_ALGS, SIG_PK, ['ed25519', 'ml-dsa-87']), ...check(ks.kem, KEM_ALGS, KEM_PK, ['x25519', 'ml-kem-1024'])];
}

export const isRootKeySet = (ks: KeySet) => ks.sign.some(k => k.alg === 'slh-dsa-sha2-256f');

/**
 * What a checker knows about a participant's rotations: their ids in order, when each previous set stopped being valid, and
 * whether the secrets of set n are said to be stolen. The network gives its own (from its state), a participant — from memory.
 */
export interface KeyTimeline { ids: readonly HashId[]; supersededAt(n: number): number | null; leaked(n: number): boolean }

/** Rotations as the checker knows them for each participant, instead of the process memory (the network takes them from its state). */
export interface KeyHistories { historyOf?: ((did: Did) => KeyTimeline) | undefined }
export const historyFor = (o: KeyHistories, did: Did): { history?: KeyTimeline } => o.historyOf ? { history: o.historyOf(did) } : {};

// Known key histories. A history only grows: a rotation that contradicts a known one is a fork of the key history and is never
// accepted, however long the other branch is (a thief could otherwise out-rotate the owner). The network has the last word on
// which branch is right and when each rotation happened (anchorRotations).
interface Known { rotations: KeyRotation[]; keyset: KeySet | null;
  /** From the network: rotation ids, the time of the block that recorded each, leaked. */ anchored: Anchored[] }
export interface Anchored { id: HashId; time: number; leaked: boolean }
const book = new Map<Did, Known>();
const BOOK_MAX = 20_000;
function learn(did: Did, rotations: readonly KeyRotation[], keyset: KeySet) {
  const k = book.get(did);
  // another branch than the known one: whoever came first stays, only the network can change that (anchorRotations)
  if (k) { const ids = idsOf(k); if (rotations.some((r, i) => i < ids.length && rotationId(r) !== ids[i])) return; }
  if (!k) {
    // participants that never rotated are only a cache: the oldest gives way
    if (book.size >= BOOK_MAX) for (const [d, x] of book) if (!x.rotations.length && !x.anchored.length) { book.delete(d); break; }
    book.set(did, { rotations: rotations.slice(), keyset, anchored: [] });
  } else if (rotations.length > k.rotations.length || (rotations.length === k.rotations.length && !k.keyset)) { k.rotations = rotations.slice(); k.keyset = keyset; }
}
/** Rotations recorded in the network state: the order and time of rotations are taken from here and not from the owner's words. */
export function anchorRotations(did: Did, anchored: readonly Anchored[]) {
  let k = book.get(did);
  if (!k) book.set(did, k = { rotations: [], keyset: null, anchored: [] });
  if (anchored.length < k.anchored.length) return;
  k.anchored = anchored.map(a => ({ ...a }));
  // the branch we knew is not the one in the network: forget it
  if (k.rotations.some((r, i) => i < anchored.length && anchored[i]!.id !== rotationId(r))) { k.rotations = []; k.keyset = null; }
}
const idsOf = (k: Known): HashId[] => [...k.anchored.map(a => a.id), ...k.rotations.slice(k.anchored.length).map(rotationId)];
/** What this process knows about a participant's rotations. */
export function keyTimeline(did: Did): KeyTimeline {
  const k = book.get(did);
  return { ids: k ? idsOf(k) : [],
    supersededAt: n => k?.anchored[n]?.time ?? (k?.rotations[n] ? parseTime(k.rotations[n]!.at) : null),
    // rotation n + 1 says whether the secrets of set n are stolen
    leaked: n => k?.anchored[n]?.leaked ?? k?.rotations[n]?.leaked ?? false };
}
/** How many of a participant's rotations the network has recorded — the number of the set that is current there. */
export const networkSetOf = (did: Did): number => book.get(did)?.anchored.length ?? 0;
/** The participant's current key set, if it has been seen (in any verified signature of it). */
export const keySetOf = (did: Did): KeySet | undefined => { const k = book.get(did); return k?.keyset && k.rotations.length >= k.anchored.length ? k.keyset : undefined; };
/** Number of the participant's latest known set (0 — the keys have not changed or we do not know of a rotation). */
export const knownGen = (did: Did): number => { const k = book.get(did); return k ? Math.max(k.rotations.length, k.anchored.length) : 0; };
/** Known key rotations of a participant. */
export const rotationsOf = (did: Did): KeyRotation[] => book.get(did)?.rotations.slice() ?? [];
/** Forget what was known about a participant's keys (in tests — "a checker that has not seen it"). */
export function forgetKeySet(did: Did) { book.delete(did); for (const k of [...verified.keys()]) if (k.startsWith(did + '|')) verified.delete(k); }
/** Remember a first set obtained in another way (for example, from a participant card). Returns its did. */
export function rememberKeySet(ks: KeySet): Did {
  const e = keySetErrors(ks);
  if (e.length) throw new TypeError(e.join('; '));
  const did = didOf(ks);
  learn(did, [], ks);
  return did;
}

// --- signature -----------------------------------------------------------------------------------

// Signature bytes: 'AXS3' ‖ u32 length ‖ canonical { inception, rotations, sign, kem } ‖ (u32 length ‖ signature) for each key of
// the current set. The signature itself proves that the current set belongs to this did, the checker does not need to ask anyone.
// A rotation adds about 2 KB: the previous sets are named by hashes.
const MAGIC = utf8('AXS3');
const SIG_DOMAIN = utf8('accord/sig/v1\n');
const MAX_SIG = 256 * 1024;
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const input = (did: Did, msg: Uint8Array) => concat(SIG_DOMAIN, utf8(did), utf8('\n'), msg);

function partsBytes(ks: KeySet, s: Secrets, m: Uint8Array, slh?: Uint8Array): Uint8Array {
  const parts = ks.sign.map(k => {
    switch (k.alg) {
      case 'ed25519': return ed25519.sign(m, s.ed);
      case 'ml-dsa-87': return (s.sign === undefined ? s.sign = nativeDsa(s.dsaSeed) : s.sign)?.(m) ?? ml_dsa87.sign(m, s.dsa);
      case 'slh-dsa-sha2-256f': return slh ?? slh_dsa_sha2_256f.sign(m, s.slh!);
    }
  });
  return concat(...parts.flatMap(p => [u32(p.length), p]));
}

/** Signatures by all keys of the set from position off to the end of the bytes; there are no extra bytes. */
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

/** Sign bytes with all keys of the current set. The first argument is the whole key pair. */
export function signBytes(keys: KeyPair, msg: Uint8Array): Uint8Array {
  return concat(signatureHead(keys), partsBytes(keys.keyset, secretsOf(keys), input(keys.did, msg)));
}
const signatureHead = (keys: KeyPair): Uint8Array => {
  const h = canonicalBytes({ inception: keys.inception, rotations: keys.rotations, sign: keys.keyset.sign, kem: keys.keyset.kem } as unknown as Json);
  return concat(MAGIC, u32(h.length), h);
};
/** The same, but the slow signature of a root set is made in another thread: for those who sign for many at once. */
export async function signBytesApart(keys: KeyPair, msg: Uint8Array, urgent = false): Promise<Uint8Array> {
  if (!keys.root) return signBytes(keys, msg);
  // the set as it is now: the keys may be rotated while the signature is being made
  const head = signatureHead(keys), set = keys.keyset, s = secretsOf(keys), m = input(keys.did, msg);
  return concat(head, partsBytes(set, s, m, await slhSignApart(m, s.slh!, urgent)));
}

const headBytes = (sig: Uint8Array): Uint8Array | null => {
  if (sig.length < 8 || !MAGIC.every((x, i) => sig[i] === x)) return null;
  const n = new DataView(sig.buffer, sig.byteOffset, sig.byteLength).getUint32(4);
  return 8 + n <= sig.length ? sig.subarray(8, 8 + n) : null;
};
/** Rotations named in a signature (null — not a signature). Does not verify the signature itself. */
export function sigRotations(sig: Uint8Array): KeyRotation[] | null {
  try {
    const h = headBytes(sig), r = h && (JSON.parse(new TextDecoder().decode(h)) as { rotations?: unknown }).rotations;
    return Array.isArray(r) ? r as KeyRotation[] : null;
  } catch { return null; }
}
/** Number of the set that made the signature (0 — the first set; null — not a signature). Does not verify the signature itself. */
export const sigGen = (sig: Uint8Array): number | null => sigRotations(sig)?.length ?? null;

interface Checked { rotations: KeyRotation[]; ids: HashId[]; keyset: KeySet }
// Repeated verification of the same bytes (the network checks one transaction at every node and at every block) is
// served from memory.
const verified = new Map<string, Checked>();
const VERIFIED_MAX = 20_000;
// Verified key histories (bytes → sets) — so as not to verify the rotations again in every signature.
const histories = new Map<string, Checked>();
const HISTORIES_MAX = 5_000;
function put<V>(m: Map<string, V>, k: string, v: V, max: number) { if (m.size >= max) m.delete(m.keys().next().value!); m.set(k, v); }

/**
 * How the time of the signature is established. There is no mode "any set": a stolen previous set would sign forever.
 * - live — the message is happening now (an envelope, a transaction, a one-time deal key): only the current set.
 * - at — the time the signer put on the object: a previous set is accepted if it was replaced after that time. The thief of a
 *   previous set can put any time, so a set declared stolen is accepted only when anchored: the time is established by someone
 *   other than the signer (a block, the position in a journal, the checker's own record).
 */
export type SignatureTime = { live: true } | { at: string | number; anchored?: boolean };
export type VerifyBytesOptions = SignatureTime & {
  /** Rotations as the checker knows them instead of the process memory (the network: only from its state, the same at all nodes). */
  history?: KeyTimeline;
};

/**
 * A signature from a did: the set in the signature belongs to this did (through its key history), the history does not contradict
 * the known one, the signatures by all keys match, and the set was in force at the time of the signature.
 */
export function verifyBytes(signer: Did, sig: Uint8Array, msg: Uint8Array, opts: VerifyBytesOptions): boolean {
  const c = sigCheck(signer, sig, msg);
  if (!c) return false;
  const known = opts.history ?? keyTimeline(signer), gen = c.ids.length;
  for (let i = 0; i < Math.min(gen, known.ids.length); i++) if (c.ids[i] !== known.ids[i]) return false;
  if (!opts.history) learn(signer, c.rotations, c.keyset);
  if (gen >= known.ids.length) return true;
  if (!('at' in opts)) return false;
  const at = typeof opts.at === 'number' ? opts.at : parseTime(opts.at), until = known.supersededAt(gen);
  if (at === null || until === null || !(at < until)) return false;
  if (opts.anchored) return true;
  // the owner keeps the secrets of previous sets too: whoever stole a later set has this one as well
  for (let n = gen; n < known.ids.length; n++) if (known.leaked(n)) return false;
  return true;
}

function sigCheck(signer: Did, sig: Uint8Array, msg: Uint8Array): Checked | null {
  try {
    if (!isDid(signer) || sig.length > MAX_SIG) return null;
    const memo = signer + '|' + toHex(sha256(concat(utf8(signer), u32(sig.length), sig, msg)));
    const seen = verified.get(memo);
    if (seen !== undefined) return seen;
    const head = headBytes(sig);
    if (!head) return null;
    const hk = signer + '|' + toHex(sha256(head));
    let h = histories.get(hk);
    if (!h) {
      const raw = JSON.parse(new TextDecoder().decode(head)) as { inception: KeySetHead; rotations: KeyRotation[]; sign: KeySet['sign']; kem: KeySet['kem'] };
      if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 4 || !Array.isArray(raw.rotations) || !sameBytes(canonicalBytes(raw as unknown as Json), head)) return null;
      const r = historyErrors(signer, raw.inception, raw.rotations);
      if (r.error) return null;
      const keyset: KeySet = { v: 1, sign: raw.sign, kem: raw.kem, next: r.head.next };
      if (keySetErrors(keyset).length || keysHash(keyset) !== r.head.keys) return null;
      h = { rotations: raw.rotations, ids: raw.rotations.map(rotationId), keyset };
      put(histories, hk, h, HISTORIES_MAX);
    }
    if (!verifyParts(h.keyset, input(signer, msg), sig, 8 + head.length)) return null;
    put(verified, memo, h, VERIFIED_MAX);
    return h;
  } catch {
    return null;
  }
}
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// --- key agreement for encryption -----------------------------------------------------------

/** Hybrid agreement: X25519 and ML-KEM-1024, the shared secret comes from both. epk and kct are passed to the recipient. */
export interface KemCapsule { epk: string; kct: string }

const kemKey = (xs: Uint8Array, ks: Uint8Array, epk: Uint8Array, kct: Uint8Array, to: Did, info: string) =>
  hkdf(sha256, concat(xs, ks), concat(epk, kct, utf8(to)), utf8('accord/kem/v1 ' + info), 32);

/** Secret for a recipient. Its key set must be known (seen in its signature). */
export function kemEncap(to: Did, info: string): { capsule: KemCapsule; key: Uint8Array } {
  const ks = keySetOf(to);
  if (!ks) throw new Error(`encryption keys of ${to} are unknown: at least one signed record or card from it is needed`);
  const xpk = fromB64u(ks.kem.find(k => k.alg === 'x25519')!.pk), kpk = fromB64u(ks.kem.find(k => k.alg === 'ml-kem-1024')!.pk);
  const esk = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(esk);
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(kpk);
  return { capsule: { epk: toB64u(epk), kct: toB64u(cipherText) }, key: kemKey(x25519.getSharedSecret(esk, xpk), sharedSecret, epk, cipherText, to, info) };
}

/** The same secret at the recipient for each of its sets — current and previous (the data may have been sealed before key rotation). */
export function kemDecapAll(keys: KeyPair, c: KemCapsule, info: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const s of [secretsOf(keys), ...keys.previous.slice().reverse().map(p => material(p, keys.root).sec)]) {
    try { const epk = fromB64u(c.epk), kct = fromB64u(c.kct); out.push(kemKey(x25519.getSharedSecret(s.x, epk), ml_kem1024.decapsulate(kct, s.kem), epk, kct, keys.did, info)); } catch { /* not this set */ }
  }
  return out;
}

/** The parts of an agreement at the recipient by the platform's own cryptography, prepared once per key; null — it has none. */
type Opener = { x: (p: Uint8Array) => Uint8Array; kem: (c: Uint8Array) => Promise<Uint8Array> } | null;
const openers = new WeakMap<object, Promise<Opener>>();
const openerOf = (of: object, x: Uint8Array, kemSeed: Uint8Array): Promise<Opener> => {
  let o = openers.get(of);
  if (!o) openers.set(of, o = nativeKem(kemSeed).then(kem => { const dh = kem && nativeX25519(x); return kem && dh ? { x: dh, kem } : null; }));
  return o;
};
/** kemDecap for whoever tries many capsules, most of them not theirs (a wallet): the same result, faster where the platform can. */
export async function kemOpen(keys: KeyPair, c: KemCapsule, info: string): Promise<Uint8Array> {
  const s = secretsOf(keys), o = await openerOf(s, s.x, s.kemSeed);
  if (!o) return kemDecap(keys, c, info);
  const epk = fromB64u(c.epk), kct = fromB64u(c.kct);
  return kemKey(o.x(epk), await o.kem(kct), epk, kct, keys.did, info);
}
/** The same for a view key. */
export async function viewOpen(v: ViewPair, c: KemCapsule, info: string): Promise<Uint8Array> {
  const o = await openerOf(v, v.x, derive(v.seed, 'ml-kem-1024', 64));
  if (!o) return viewDecap(v, c, info);
  const epk = fromB64u(c.epk), kct = fromB64u(c.kct);
  return kemKey(o.x(epk), await o.kem(kct), epk, kct, viewName(fromB64u(v.pub)), info);
}

/** The same secret at the recipient. */
export function kemDecap(keys: KeyPair, c: KemCapsule, info: string): Uint8Array {
  const s = secretsOf(keys), epk = fromB64u(c.epk), kct = fromB64u(c.kct);
  return kemKey(x25519.getSharedSecret(s.x, epk), ml_kem1024.decapsulate(kct, s.kem), epk, kct, keys.did, info);
}

// --- a separate encryption key ---------------------------------------------------------------

/** A pair for encryption only, not tied to a did: whoever is given its seed reads what was encrypted for it and nothing else of the owner's. */
export interface ViewPair { pub: string; seed: Uint8Array; x: Uint8Array; kem: Uint8Array }
export function viewPair(seed: Uint8Array): ViewPair {
  const x = derive(seed, 'x25519', 32), kem = ml_kem1024.keygen(derive(seed, 'ml-kem-1024', 64));
  return { pub: toB64u(concat(x25519.getPublicKey(x), kem.publicKey)), seed: seed.slice(), x, kem: kem.secretKey };
}
const VIEW_LEN = 32 + 1568;
const viewName = (pub: Uint8Array) => `view:${toHex(sha256(pub))}` as Did;
/** The same hybrid agreement for a public view key. */
export function viewEncap(pub: string, info: string): { capsule: KemCapsule; key: Uint8Array } {
  const p = fromB64u(pub);
  if (p.length !== VIEW_LEN) throw new Error('view key: length');
  const esk = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(esk);
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(p.slice(32));
  return { capsule: { epk: toB64u(epk), kct: toB64u(cipherText) }, key: kemKey(x25519.getSharedSecret(esk, p.slice(0, 32)), sharedSecret, epk, cipherText, viewName(p), info) };
}
export function viewDecap(v: ViewPair, c: KemCapsule, info: string): Uint8Array {
  const epk = fromB64u(c.epk), kct = fromB64u(c.kct);
  return kemKey(x25519.getSharedSecret(v.x, epk), ml_kem1024.decapsulate(kct, v.kem), epk, kct, viewName(fromB64u(v.pub)), info);
}
