// Запечатанные данные: шифрование для конкретных получателей по их did. spec: 04 §Закрытые условия
// Ключ каждому получателю — гибридное согласование X25519 + ML-KEM-1024 (identity.ts), данные — AES-256-GCM. ADR 0019
import { canonicalBytes, type Json } from './canonical.ts';
import { isDid, kemEncap, kemDecapAll, type Did, type KeyPair } from './identity.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromB64u, toB64u, utf8 } from './bytes.ts';

export const SEALED_ALG = 'x25519-mlkem1024-hkdf-sha256-aes256gcm';
const AAD = utf8('accord/sealed/v1');

export interface Sealed {
  v: 1;
  alg: typeof SEALED_ALG;
  /** to нет — получатели скрыты: каждый пробует открыть все капсулы (spec 04 §Запечатанные данные). */
  recipients: { to?: Did; epk: string; kct: string; nonce: string; key: string }[];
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

/**
 * Зашифровать значение для списка получателей. Прочитать могут только они.
 * hideRecipients — не писать did получателей (тот, кто хранит шифр, не узнает, кому он); порядок капсул перемешан.
 */
export async function seal(value: Json, recipients: Did[], opts: { hideRecipients?: boolean } = {}): Promise<Sealed> {
  if (!recipients.length || !recipients.every(isDid)) throw new TypeError('нужен хотя бы один получатель did');
  const cek = rand(32), nonce = rand(12);
  const ct = await gcm(cek, nonce, canonicalBytes(value));
  const out: Sealed['recipients'] = [];
  for (const to of [...new Set(recipients)]) {
    const { capsule, key } = kemEncap(to, 'sealed');
    const n = rand(12);
    out.push({ ...(opts.hideRecipients ? {} : { to }), ...capsule, nonce: toB64u(n), key: toB64u(await gcm(key, n, cek)) });
  }
  if (opts.hideRecipients) for (let i = out.length - 1; i > 0; i--) { const j = crypto.getRandomValues(new Uint32Array(1))[0]! % (i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return { v: 1, alg: SEALED_ALG, recipients: out, nonce: toB64u(nonce), ct: toB64u(ct) };
}

/** Открыть запечатанное своим ключом. Ошибка — если мы не получатель или данные подменены. */
export async function unseal(s: Sealed, keys: KeyPair): Promise<Json> {
  if (s?.v !== 1 || s.alg !== SEALED_ALG) throw new Error('неизвестный формат запечатанных данных');
  // получатели названы — своя капсула; скрыты — пробуем все (чужая капсула не откроется: GCM не сойдётся)
  const mine = s.recipients.some(x => x.to !== undefined) ? s.recipients.filter(x => x.to === keys.did) : s.recipients;
  if (!mine.length) throw new Error('эти данные запечатаны не для нас');
  // запечатано могло быть для прежнего набора ключей (до смены) — пробуем каждый свой набор
  let cek: Uint8Array | null = null;
  outer: for (const r of mine) for (const k of kemDecapAll(keys, r, 'sealed')) { try { cek = await gcm(k, fromB64u(r.nonce), fromB64u(r.key), true); break outer; } catch { /* не этот набор или не наша капсула */ } }
  if (!cek) throw new Error('не открывается ни одним нашим набором ключей');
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
