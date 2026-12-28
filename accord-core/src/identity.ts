// Identity and keys. spec: 01; ADR 0019
// A participant is a key set: classical (Ed25519, X25519) and post-quantum (ML-DSA-87, ML-KEM-1024), and for root
// participants also SLH-DSA. The did is the hash of the set; every signature carries the whole set and signatures by
// ALL its keys. If one algorithm is broken, the others keep the signature safe. A new algorithm is a new name in the
// set, without a fork.
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_256f } from '@noble/post-quantum/slh-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58 } from '@scure/base';
import { concat, fromB64u, toB64u, toHex, utf8 } from './bytes.ts';
import { canonicalBytes, hashId, type HashId, type Json } from './canonical.ts';

/** Participant identifier: did:accord:z + base58btc(SHA-256(canonical key set)). */
export type Did = `did:accord:z${string}`;
const DID_PREFIX = 'did:accord:z';

/** Signature algorithms: every key of the set signs every message. */
export const SIG_ALGS = ['ed25519', 'ml-dsa-87', 'slh-dsa-sha2-256f'] as const;
/** Key agreement algorithms for encryption: the shared secret comes from both. */
export const KEM_ALGS = ['x25519', 'ml-kem-1024'] as const;
export type SigAlg = typeof SIG_ALGS[number];
export type KemAlg = typeof KEM_ALGS[number];

export interface PublicKey<A extends string = string> { alg: A; pk: string } // pk — base64url
/** Set of public keys. next — hash of the public keys of the next set (key rotation announced in advance). */
export interface KeySet { v: 1; sign: PublicKey<SigAlg>[]; kem: PublicKey<KemAlg>[]; next: HashId }

/**
 * Key rotation (spec 01 §Key rotation): a new set whose public keys give the hash announced in next of the previous one.
 * Signed by the new set itself — only whoever has the secret announced in advance can make it. n — number of
 * the new set (the first is 0, after the first rotation — 1), prev — hashId of the previous set, at — when rotated.
 */
export interface KeyRotation { v: 1; did: Did; n: number; prev: HashId; keys: KeySet; at: string; sig: string }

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
  /** the first set: its hash is the did */
  inception: KeySet;
  /** key rotations in order, from the first set to the current one */
  rotations: KeyRotation[];
  /** secrets of the previous sets — to open data sealed for them earlier */
  previous: Uint8Array[];
  /** secret of the first set: what must not change with key rotation is derived from it (the wallet address) */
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

/** did of a key set. */
export const didOf = (ks: KeySet): Did => `${DID_PREFIX}${base58.encode(sha256(canonicalBytes(ks)))}`;

/** Hash of the set's public keys from the secret — what is announced in next. */
export const nextCommitment = (seed: Uint8Array, opts: { root?: boolean } = {}): HashId => hashId(material(seed, !!opts.root).pub);
/** Secret of the next set if no separate one is given: derived from the current one (spec 01 §Master secret). */
export const derivedNextSecret = (seed: Uint8Array) => derive(seed, 'next', 32);

/**
 * Key pair from a secret. next — a separate secret of the next set (or its hash if the secret itself is kept in another
 * place): then a stolen current secret does not allow rotating the keys in the owner's place. Without next the next one
 * is derived from the seed.
 */
export function keyPairFromSeed(seed: Uint8Array, opts: { root?: boolean; next?: Uint8Array | HashId } = {}): KeyPair {
  if (seed.length !== 32) throw new TypeError('seed must be 32 bytes');
  const root = !!opts.root;
  const now = material(seed, root);
  // the public keys of the next set are shown nowhere before the rotation — only their hash
  const next = typeof opts.next === 'string' ? opts.next : hashId(material(opts.next ?? derivedNextSecret(seed), root).pub);
  const keyset: KeySet = { v: 1, sign: now.pub.sign, kem: now.pub.kem, next };
  const k: KeyPair = { did: didOf(keyset), keyset, secretKey: seed.slice(), root, gen: 0, inception: keyset, rotations: [], previous: [], origin: seed.slice() };
  secrets.set(k, now.sec);
  book.set(k.did, { inception: keyset, rotations: [], keyset });
  return k;
}

/**
 * Restore a pair after key rotations: secret of the current set, hash of the next one, the first set and the rotations,
 * secrets of the previous ones. The rotations are verified; the current set must be the last of them.
 */
export function keyPairFromHistory(input: { seed: Uint8Array; root?: boolean; next: HashId; inception: KeySet; rotations: KeyRotation[]; previous: Uint8Array[] }): KeyPair {
  const root = !!input.root, did = didOf(input.inception);
  const h = historyErrors(did, input.inception, input.rotations);
  if (h.errors.length) throw new Error(`key history: ${h.errors.join('; ')}`);
  const now = material(input.seed, root);
  const keyset: KeySet = { v: 1, sign: now.pub.sign, kem: now.pub.kem, next: input.next };
  if (canonicalBytes(keyset).join() !== canonicalBytes(h.keyset).join()) throw new Error('the secret is not from the last set in the history');
  const k: KeyPair = { did, keyset, secretKey: input.seed.slice(), root, gen: input.rotations.length, inception: input.inception, rotations: input.rotations.slice(),
    previous: input.previous.map(p => p.slice()), origin: (input.previous[0] ?? input.seed).slice() };
  secrets.set(k, now.sec);
  learn(did, input.inception, input.rotations);
  return k;
}

const ROT_DOMAIN = utf8('accord/keys/v1\n');
const rotationBytes = (r: Omit<KeyRotation, 'sig'>) => concat(ROT_DOMAIN, canonicalBytes({ v: r.v, did: r.did, n: r.n, prev: r.prev, keys: r.keys, at: r.at }));

/**
 * Rotate the keys to the announced set. nextSeed — the secret whose hash is announced in next of the current set; after
 * — the secret of the set after it (its hash goes into next of the new one). The pair changes in place; the rotation
 * record is returned — it is published in the journal so that everyone learns at once.
 */
export function rotateKeys(k: KeyPair, nextSeed: Uint8Array, o: { after?: Uint8Array | HashId; now?: Date } = {}): KeyRotation {
  if (nextSeed.length !== 32) throw new TypeError('the secret of the next set must be 32 bytes');
  const m = material(nextSeed, k.root);
  if (hashId(m.pub) !== k.keyset.next) throw new Error('this is not the announced next set: the secret does not fit');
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

/** Verify a key history: the first set gives the did, each rotation leads to the announced set and is signed by it. */
function historyErrors(did: Did, inception: KeySet, rotations: KeyRotation[]): { errors: string[]; keyset: KeySet } {
  if (keySetErrors(inception).length) return { errors: ['the first set is invalid'], keyset: inception };
  if (didOf(inception) !== did) return { errors: ['the first set does not give this did'], keyset: inception };
  let cur = inception;
  for (const [i, r] of rotations.entries()) {
    if (!r || r.v !== 1 || r.did !== did || r.n !== i + 1 || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at)) || typeof r.sig !== 'string') return { errors: [`rotation ${i + 1}: fields`], keyset: cur };
    if (Object.keys(r).length !== 7) return { errors: [`rotation ${i + 1}: extra fields`], keyset: cur };
    if (keySetErrors(r.keys).length) return { errors: [`rotation ${i + 1}: invalid set`], keyset: cur };
    if (r.prev !== hashId(cur as unknown as Json)) return { errors: [`rotation ${i + 1}: wrong prev`], keyset: cur };
    if (hashId({ sign: r.keys.sign, kem: r.keys.kem } as unknown as Json) !== cur.next) return { errors: [`rotation ${i + 1}: the set is not the announced one`], keyset: cur };
    if (i > 0 && Date.parse(r.at) < Date.parse(rotations[i - 1]!.at)) return { errors: [`rotation ${i + 1}: earlier than the previous one`], keyset: cur };
    let sig: Uint8Array;
    try { sig = fromB64u(r.sig); } catch { return { errors: [`rotation ${i + 1}: signature`], keyset: cur }; }
    if (!verifyParts(r.keys, input(did, rotationBytes(r)), sig, 0)) return { errors: [`rotation ${i + 1}: the signature does not match`], keyset: cur };
    cur = r.keys;
  }
  return { errors: [], keyset: cur };
}

/** Verify a key rotation record on its own (for example, from a journal): it continues the known history of the did. */
export function verifyRotation(r: unknown): { ok: true; rotation: KeyRotation } | { ok: false; errors: string[] } {
  const rot = r as KeyRotation;
  if (!rot || !isDid(rot.did)) return { ok: false, errors: ['key rotation: did'] };
  const known = book.get(rot.did);
  if (!known) return { ok: false, errors: ['the first set of this did is unknown'] };
  const prior = known.rotations.slice(0, rot.n - 1);
  if (prior.length !== rot.n - 1) return { ok: false, errors: ['previous key rotations are unknown'] };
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

// Sets seen in verified signatures and created keys: the first set (its hash is the did), rotations and the current set.
// Once a rotation is known, signatures by the previous set made after the rotation are not accepted.
interface Known { inception: KeySet; rotations: KeyRotation[]; keyset: KeySet }
const book = new Map<Did, Known>();
function learn(did: Did, inception: KeySet, rotations: KeyRotation[]) {
  const k = book.get(did);
  if (k && k.rotations.length >= rotations.length) return;
  book.set(did, { inception, rotations: rotations.slice(), keyset: rotations.at(-1)?.keys ?? inception });
}
/** The participant's current key set, if it has been seen (in any verified signature of it). */
export const keySetOf = (did: Did): KeySet | undefined => book.get(did)?.keyset;
/** Number of the participant's latest known set (0 — the keys have not changed or we do not know of a rotation). */
export const knownGen = (did: Did): number => book.get(did)?.rotations.length ?? 0;
/** Known key rotations of a participant — they can be passed on to others (participant card). */
export const rotationsOf = (did: Did): KeyRotation[] => book.get(did)?.rotations.slice() ?? [];
/** When set gen was replaced by the next one (null — not replaced or we do not know of a rotation). */
export const supersededAt = (did: Did, gen: number): string | null => book.get(did)?.rotations[gen]?.at ?? null;
/** Forget what was known about a participant's keys (cache cleanup; in tests — "a checker that has not seen it"). */
export function forgetKeySet(did: Did) { book.delete(did); for (const k of [...verified.keys()]) if (k.startsWith(did + '|')) verified.delete(k); canonOf.delete(did); }
/** Remember a set obtained in another way (for example, from a participant card). Returns its did. */
export function rememberKeySet(ks: KeySet): Did {
  const e = keySetErrors(ks);
  if (e.length) throw new TypeError(e.join('; '));
  const did = didOf(ks);
  if (!book.has(did)) book.set(did, { inception: ks, rotations: [], keyset: ks });
  return did;
}

// --- signature -----------------------------------------------------------------------------------

// Signature bytes: 'AXS1' ‖ u32 length ‖ canonical key set ‖ (u32 length ‖ signature) for each key of the set. After
// key rotation — 'AXS2' ‖ u32 length ‖ canonical { inception, rotations } ‖ signatures by the current set: the
// signature itself proves that the current set belongs to this did, the checker does not need to ask anyone.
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
  const parts = partsBytes(keys.keyset, secretsOf(keys), input(keys.did, msg));
  if (keys.gen === 0) { const ks = canonicalBytes(keys.keyset); return concat(MAGIC, u32(ks.length), ks, parts); }
  const h = canonicalBytes({ inception: keys.inception, rotations: keys.rotations } as unknown as Json);
  return concat(MAGIC2, u32(h.length), h, parts);
}

/** Time of each rotation from the history in a signature (empty — the first set; null — not a signature). Does not verify the signature itself. */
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

/** Number of the set that made the signature (0 — the first set; null — not a signature). Does not verify the signature itself. */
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

// Repeated verification of the same bytes (the network checks one transaction at every node and at every block) is
// served from memory.
const verified = new Map<string, number>();
const VERIFIED_MAX = 20_000;
// Verified key histories (bytes → set and number) — so as not to verify the rotations again in every signature.
const histories = new Map<string, { keyset: KeySet; gen: number }>();

export interface VerifyBytesOptions {
  /** The message is live (an envelope): a signature by the previous set after a known rotation is not accepted. */
  live?: boolean;
  /** The time the signer put on the object: a signature by a set replaced before that time is not accepted. */
  at?: string;
  /**
   * Own record of rotations instead of the process memory (the network: rotations written in its state are the same at
   * all nodes). gen — number of the last set the checker knows; supersededAt(n) — when set n was replaced.
   */
  history?: { gen: number; supersededAt(n: number): string | null };
}

/**
 * A signature from a did: the set in the signature belongs to this did (its hash itself or through the rotation
 * history), and the signatures by all its keys match. A signature by the previous set is valid for what was signed
 * before the rotation (history is not lost); after it — no.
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
        // the set is seen for the first time: parse, verify and compare with the did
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

/** The same secret at the recipient. */
export function kemDecap(keys: KeyPair, c: KemCapsule, info: string): Uint8Array {
  const s = secretsOf(keys), epk = fromB64u(c.epk), kct = fromB64u(c.kct);
  return kemKey(x25519.getSharedSecret(s.x, epk), ml_kem1024.decapsulate(kct, s.kem), epk, kct, keys.did, info);
}
