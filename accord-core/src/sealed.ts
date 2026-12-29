// Sealed data: encryption for specific recipients by their did. spec: 04 §Private terms
// The key for each recipient is a hybrid agreement X25519 + ML-KEM-1024 (identity.ts), the data is AES-256-GCM. ADR
// 0019
import { canonicalBytes, type Json } from './canonical.ts';
import { isDid, kemEncap, kemDecapAll, type Did, type KeyPair } from './identity.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const SEALED_ALG = 'x25519-mlkem1024-hkdf-sha256-aes256gcm';
const AAD = utf8('accord/sealed/v1');

export interface Sealed {
  v: 1;
  alg: typeof SEALED_ALG;
  /** No to — the recipients are hidden: everyone tries to open all capsules (spec 04 §Sealed data). */
  recipients: { to?: Did; epk: string; kct: string; nonce: string; key: string }[];
  nonce: string;
  ct: string;
  /**
   * Commitment to the content key and the plaintext. It is under the signature of whatever the sealed data is part of, so all
   * recipients have been given the same thing: each checks it after opening, and whoever got a capsule that does not open can be
   * shown the content key by another recipient (revealKey → openWithKey) and be sure that this is what was signed.
   */
  commit: string;
}
const commitTo = (cek: Uint8Array, pt: Uint8Array) => toB64u(sha256(concat(utf8('accord/sealed-commit/v1\n'), cek, sha256(pt))));

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

async function gcm(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, decrypt = false): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', buf(key), 'AES-GCM', false, [decrypt ? 'decrypt' : 'encrypt']);
  const p = { name: 'AES-GCM', iv: buf(nonce), additionalData: buf(AAD) };
  return new Uint8Array(decrypt ? await crypto.subtle.decrypt(p, k, buf(data)) : await crypto.subtle.encrypt(p, k, buf(data)));
}

/**
 * Encrypt a value for a list of recipients. Only they can read it. hideRecipients — do not write the recipients' dids
 * (whoever stores the ciphertext will not learn whom it is for); the order of capsules is shuffled.
 */
export async function seal(value: Json, recipients: Did[], opts: { hideRecipients?: boolean } = {}): Promise<Sealed> {
  if (!recipients.length || !recipients.every(isDid)) throw new TypeError('at least one recipient did is required');
  const cek = rand(32), nonce = rand(12), pt = canonicalBytes(value);
  const ct = await gcm(cek, nonce, pt);
  const out: Sealed['recipients'] = [];
  for (const to of [...new Set(recipients)]) {
    const { capsule, key } = kemEncap(to, 'sealed');
    const n = rand(12);
    out.push({ ...(opts.hideRecipients ? {} : { to }), ...capsule, nonce: toB64u(n), key: toB64u(await gcm(key, n, cek)) });
  }
  if (opts.hideRecipients) for (let i = out.length - 1; i > 0; i--) { const j = crypto.getRandomValues(new Uint32Array(1))[0]! % (i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return { v: 1, alg: SEALED_ALG, recipients: out, nonce: toB64u(nonce), ct: toB64u(ct), commit: commitTo(cek, pt) };
}

/** Open sealed data with our key. An error if we are not a recipient or the data has been tampered with. */
export const unseal = async (s: Sealed, keys: KeyPair): Promise<Json> => openWithKey(s, await revealKey(s, keys));

/** The content key, taken from our capsule: to show the sealed data to someone else, for example to an arbiter whose capsule does not open. */
export async function revealKey(s: Sealed, keys: KeyPair): Promise<string> {
  if (s?.v !== 1 || s.alg !== SEALED_ALG) throw new Error('unknown format of sealed data');
  // recipients are named — our own capsule; hidden — we try all of them (someone else's capsule will not open: GCM will
  // not match)
  const mine = s.recipients.some(x => x.to !== undefined) ? s.recipients.filter(x => x.to === keys.did) : s.recipients;
  if (!mine.length) throw new Error('this data is not sealed for us');
  // it may have been sealed for a previous key set (before rotation) — we try each of our sets
  let cek: Uint8Array | null = null;
  outer: for (const r of mine) for (const k of kemDecapAll(keys, r, 'sealed')) { try { cek = await gcm(k, fromB64u(r.nonce), fromB64u(r.key), true); break outer; } catch { /* not this set or not our capsule */ } }
  if (!cek) throw new Error('none of our key sets can open it');
  return toB64u(cek);
}
/** Open with a content key: the data MUST be what the commitment names. */
export async function openWithKey(s: Sealed, key: string): Promise<Json> {
  const cek = fromB64u(key), pt = await gcm(cek, fromB64u(s.nonce), fromB64u(s.ct), true);
  if (commitTo(cek, pt) !== s.commit) throw new Error('the sealed data is not what was committed to');
  return JSON.parse(new TextDecoder().decode(pt)) as Json;
}

export const isSealed = (x: unknown): x is Sealed =>
  typeof x === 'object' && x !== null && (x as Sealed).alg === SEALED_ALG && Array.isArray((x as Sealed).recipients);

/** Every sealed part inside a value. */
export function sealedParts(x: unknown, out: Sealed[] = []): Sealed[] {
  if (isSealed(x)) out.push(x);
  else if (x && typeof x === 'object') for (const v of Object.values(x)) sealedParts(v, out);
  return out;
}
/** Open the parts whose content keys we were shown (opened: commitment → key); the others, and those whose key does not fit, stay sealed. */
export async function openParts(x: Json, opened: Record<string, string>): Promise<Json> {
  if (isSealed(x)) return opened[x.commit] ? openWithKey(x, opened[x.commit]!).catch(() => x as unknown as Json) : x as unknown as Json;
  if (Array.isArray(x)) return Promise.all(x.map(v => openParts(v, opened)));
  return x && typeof x === 'object' ? Object.fromEntries(await Promise.all(Object.entries(x).map(async ([k, v]) => [k, await openParts(v, opened)] as const))) : x;
}

// ---------- group key (ADR 0017): one ciphertext for many — channel posts, a period key ----------

export const KEYED_ALG = 'aes256gcm';
/** Encrypted with a group key: the key id is the hash of the key, by which a recipient finds its key. */
export interface Keyed { v: 0; alg: typeof KEYED_ALG; key_id: string; nonce: string; ct: string }
/** A new random group key (32 bytes, base64url). */
export const newGroupKey = (): string => toB64u(rand(32));
export const groupKeyId = (key: string): string => toB64u(sha256(fromB64u(key))).slice(0, 22);
export async function encryptWithKey(value: Json, key: string): Promise<Keyed> {
  const nonce = rand(12);
  return { v: 0, alg: KEYED_ALG, key_id: groupKeyId(key), nonce: toB64u(nonce), ct: toB64u(await gcm(fromB64u(key), nonce, canonicalBytes(value))) };
}
export async function decryptWithKey(k: Keyed, key: string): Promise<Json> {
  if (k?.v !== 0 || k.alg !== KEYED_ALG) throw new Error('unknown format');
  if (k.key_id !== groupKeyId(key)) throw new Error('this is encrypted with another key');
  return JSON.parse(new TextDecoder().decode(await gcm(fromB64u(key), fromB64u(k.nonce), fromB64u(k.ct), true))) as Json;
}
export const isKeyed = (x: unknown): x is Keyed => typeof x === 'object' && x !== null && (x as Keyed).alg === KEYED_ALG && typeof (x as Keyed).key_id === 'string';
