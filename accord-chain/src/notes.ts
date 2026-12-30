// Encrypting a note for a recipient without saying who it is: the recipient recognizes their notes by trying to decrypt them.
// The key is the core's hybrid key agreement (X25519 + ML-KEM-1024), ADR 0019.
import { kemEncap, kemOpen, viewEncap, viewOpen, type ViewPair, toB64u, fromB64u, type Did, type KeyPair } from 'accord-core';

export interface NotePlain { value: number; currency: string; rho: string; owner: string }
export interface NoteCipher { epk: string; kct: string; nonce: string; ct: string }

const INFO = 'note';
const aes = (k: Uint8Array) => crypto.subtle.importKey('raw', k as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);

export async function encryptNote(note: NotePlain, to: Did | { did: Did; view?: string }): Promise<NoteCipher> {
  const { capsule, key } = typeof to === 'string' ? kemEncap(to, INFO) : to.view ? viewEncap(to.view, INFO) : kemEncap(to.did, INFO);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await aes(key), new TextEncoder().encode(JSON.stringify(note))));
  return { ...capsule, nonce: toB64u(nonce), ct: toB64u(ct) };
}

/** Encrypt any value for a recipient without naming them (line openings, hidden amounts). */
export async function encryptFor(value: unknown, to: Did | { did: Did; view?: string; owner?: string }): Promise<NoteCipher> {
  return encryptNote(value as NotePlain, to);
}
/** null — not for us. */
export async function decryptFor<T>(c: NoteCipher, keys: KeyPair | ViewPair): Promise<T | null> {
  return (await decryptNote(c, keys)) as unknown as T | null;
}

/** null — the note is not ours. */
export async function decryptNote(c: NoteCipher, keys: KeyPair | ViewPair): Promise<NotePlain | null> {
  try {
    const key = await ('did' in keys ? kemOpen(keys, c, INFO) : viewOpen(keys, c, INFO));
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(c.nonce) as Uint8Array<ArrayBuffer> }, await aes(key), fromB64u(c.ct) as Uint8Array<ArrayBuffer>);
    return JSON.parse(new TextDecoder().decode(pt)) as NotePlain;
  } catch { return null; }
}

export const isNoteCipher = (x: unknown): x is NoteCipher => {
  const c = x as NoteCipher;
  return !!c && typeof c === 'object' && typeof c.epk === 'string' && typeof c.kct === 'string' && c.kct.length < 4096 && typeof c.nonce === 'string' && typeof c.ct === 'string' && c.ct.length < 2048;
};
