// Шифрование записи для получателя без указания, кто он: получатель узнаёт свои записи, пробуя расшифровать.
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { publicKeyFromDid, toB64u, fromB64u, type Did, type KeyPair } from 'aox-core';

export interface NotePlain { value: number; currency: string; rho: string; owner: string }
export interface NoteCipher { epk: string; nonce: string; ct: string }

const INFO = new TextEncoder().encode('aox/note/v0');
const key = (shared: Uint8Array, epk: Uint8Array) => hkdf(sha256, shared, epk, INFO, 32);
const aes = (k: Uint8Array) => crypto.subtle.importKey('raw', k as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);

export async function encryptNote(note: NotePlain, to: Did): Promise<NoteCipher> {
  const esk = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(esk);
  const shared = x25519.getSharedSecret(esk, ed25519.utils.toMontgomery(publicKeyFromDid(to)));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await aes(key(shared, epk)), new TextEncoder().encode(JSON.stringify(note))));
  return { epk: toB64u(epk), nonce: toB64u(nonce), ct: toB64u(ct) };
}

/** Зашифровать любое значение для получателя без его имени (открытия строк, скрытые суммы). */
export async function encryptFor(value: unknown, to: Did): Promise<NoteCipher> {
  return encryptNote(value as NotePlain, to);
}
/** null — не для нас. */
export async function decryptFor<T>(c: NoteCipher, keys: KeyPair): Promise<T | null> {
  return (await decryptNote(c, keys)) as unknown as T | null;
}

/** null — запись не наша. */
export async function decryptNote(c: NoteCipher, keys: KeyPair): Promise<NotePlain | null> {
  try {
    const epk = fromB64u(c.epk);
    const shared = x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(keys.secretKey), epk);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(c.nonce) as Uint8Array<ArrayBuffer> }, await aes(key(shared, epk)), fromB64u(c.ct) as Uint8Array<ArrayBuffer>);
    return JSON.parse(new TextDecoder().decode(pt)) as NotePlain;
  } catch { return null; }
}

export const isNoteCipher = (x: unknown): x is NoteCipher => {
  const c = x as NoteCipher;
  return !!c && typeof c === 'object' && typeof c.epk === 'string' && typeof c.nonce === 'string' && typeof c.ct === 'string' && c.ct.length < 2048;
};
