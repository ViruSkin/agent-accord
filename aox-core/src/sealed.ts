// Запечатанные данные: шифрование для конкретных получателей по их did. spec: 04 §Закрытые условия
// X25519 (из ключей Ed25519) + HKDF-SHA256 + AES-256-GCM (WebCrypto).
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, type Json } from './canonical.ts';
import { publicKeyFromDid, isDid, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const SEALED_ALG = 'x25519-hkdf-sha256-aes256gcm';
const AAD = utf8('aox/sealed/v0');

export interface Sealed {
  v: 0;
  alg: typeof SEALED_ALG;
  epk: string;
  recipients: { to: Did; nonce: string; key: string }[];
  nonce: string;
  ct: string;
}

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

async function gcm(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, decrypt = false): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', buf(key), 'AES-GCM', false, [decrypt ? 'decrypt' : 'encrypt']);
  const p = { name: 'AES-GCM', iv: buf(nonce), additionalData: buf(AAD) };
  return new Uint8Array(decrypt ? await crypto.subtle.decrypt(p, k, buf(data)) : await crypto.subtle.encrypt(p, k, buf(data)));
}

const kek = (shared: Uint8Array, epk: Uint8Array, rpk: Uint8Array) => hkdf(sha256, shared, concat(epk, rpk), utf8('aox/sealed/v0 kek'), 32);

/** Зашифровать значение для списка получателей. Прочитать могут только они. */
export async function seal(value: Json, recipients: Did[]): Promise<Sealed> {
  if (!recipients.length || !recipients.every(isDid)) throw new TypeError('нужен хотя бы один получатель did');
  const cek = rand(32), nonce = rand(12);
  const ct = await gcm(cek, nonce, canonicalBytes(value));
  const esk = x25519.utils.randomSecretKey();
  const epk = x25519.getPublicKey(esk);
  const out: Sealed['recipients'] = [];
  for (const to of [...new Set(recipients)]) {
    const rpk = ed25519.utils.toMontgomery(publicKeyFromDid(to));
    const n = rand(12);
    out.push({ to, nonce: toB64u(n), key: toB64u(await gcm(kek(x25519.getSharedSecret(esk, rpk), epk, rpk), n, cek)) });
  }
  return { v: 0, alg: SEALED_ALG, epk: toB64u(epk), recipients: out, nonce: toB64u(nonce), ct: toB64u(ct) };
}

/** Открыть запечатанное своим ключом. Ошибка — если мы не получатель или данные подменены. */
export async function unseal(s: Sealed, keys: KeyPair): Promise<Json> {
  if (s?.v !== 0 || s.alg !== SEALED_ALG) throw new Error('неизвестный формат запечатанных данных');
  const r = s.recipients.find(x => x.to === keys.did);
  if (!r) throw new Error('эти данные запечатаны не для нас');
  const epk = fromB64u(s.epk);
  const xsk = ed25519.utils.toMontgomerySecret(keys.secretKey);
  const rpk = x25519.getPublicKey(xsk);
  const cek = await gcm(kek(x25519.getSharedSecret(xsk, epk), epk, rpk), fromB64u(r.nonce), fromB64u(r.key), true);
  const pt = await gcm(cek, fromB64u(s.nonce), fromB64u(s.ct), true);
  return JSON.parse(new TextDecoder().decode(pt)) as Json;
}

export const isSealed = (x: unknown): x is Sealed =>
  typeof x === 'object' && x !== null && (x as Sealed).alg === SEALED_ALG && Array.isArray((x as Sealed).recipients);

// ---------- общий ключ (ADR 0017): один зашифрованный текст для многих — посты канала, ключ периода ----------

export const KEYED_ALG = 'aes256gcm';
/** Зашифровано общим ключом: id ключа — хеш ключа, по нему получатель находит свой ключ. */
export interface Keyed { v: 0; alg: typeof KEYED_ALG; key_id: string; nonce: string; ct: string }
/** Новый случайный общий ключ (32 байта, base64url). */
export const newGroupKey = (): string => toB64u(rand(32));
export const groupKeyId = (key: string): string => toB64u(sha256(fromB64u(key))).slice(0, 22);
export async function encryptWithKey(value: Json, key: string): Promise<Keyed> {
  const nonce = rand(12);
  return { v: 0, alg: KEYED_ALG, key_id: groupKeyId(key), nonce: toB64u(nonce), ct: toB64u(await gcm(fromB64u(key), nonce, canonicalBytes(value))) };
}
export async function decryptWithKey(k: Keyed, key: string): Promise<Json> {
  if (k?.v !== 0 || k.alg !== KEYED_ALG) throw new Error('неизвестный формат');
  if (k.key_id !== groupKeyId(key)) throw new Error('это зашифровано другим ключом');
  return JSON.parse(new TextDecoder().decode(await gcm(fromB64u(key), fromB64u(k.nonce), fromB64u(k.ct), true))) as Json;
}
export const isKeyed = (x: unknown): x is Keyed => typeof x === 'object' && x !== null && (x as Keyed).alg === KEYED_ALG && typeof (x as Keyed).key_id === 'string';
