// Идентичность и ключи. spec: 01
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { concat } from './bytes.ts';

/** Идентификатор участника в формате did:key (Ed25519). */
export type Did = `did:key:z${string}`;

export interface KeyPair {
  did: Did;
  publicKey: Uint8Array; // 32 байта
  secretKey: Uint8Array; // 32 байта (seed)
}

// multicodec ed25519-pub = 0xed, в varint: 0xed 0x01
const ED25519_PUB_PREFIX = new Uint8Array([0xed, 0x01]);

export function didFromPublicKey(publicKey: Uint8Array): Did {
  if (publicKey.length !== 32) throw new TypeError('открытый ключ Ed25519 должен быть 32 байта');
  return `did:key:z${base58.encode(concat(ED25519_PUB_PREFIX, publicKey))}`;
}

export function publicKeyFromDid(did: string): Uint8Array {
  if (!did.startsWith('did:key:z')) throw new TypeError(`не did:key в base58btc: ${did}`);
  const raw = base58.decode(did.slice('did:key:z'.length));
  if (raw.length !== 34 || raw[0] !== 0xed || raw[1] !== 0x01) throw new TypeError(`did:key не Ed25519: ${did}`);
  return raw.slice(2);
}

export function isDid(s: unknown): s is Did {
  if (typeof s !== 'string') return false;
  try { publicKeyFromDid(s); return true; } catch { return false; }
}

export function keyPairFromSeed(seed: Uint8Array): KeyPair {
  if (seed.length !== 32) throw new TypeError('seed должен быть 32 байта');
  const publicKey = ed25519.getPublicKey(seed);
  return { did: didFromPublicKey(publicKey), publicKey, secretKey: seed.slice() };
}

export const generateKeyPair = (): KeyPair => keyPairFromSeed(ed25519.utils.randomSecretKey());

export const signBytes = (secretKey: Uint8Array, msg: Uint8Array): Uint8Array => ed25519.sign(msg, secretKey);

export function verifyBytes(signer: Did | Uint8Array, sig: Uint8Array, msg: Uint8Array): boolean {
  try {
    const pk = typeof signer === 'string' ? publicKeyFromDid(signer) : signer;
    return ed25519.verify(sig, msg, pk);
  } catch {
    return false;
  }
}
