// The platform's own post-quantum cryptography, where it has one: tens of times faster than JavaScript and constant-time. The bytes are the same
// (FIPS 203, FIPS 204), so it is only a matter of speed; without it everything goes on in JavaScript.
// Signatures are not CHECKED here: whether an operation is valid must not depend on the platform a node of the network runs on.
import type * as NodeCrypto from 'node:crypto';

type Decap = (cipherText: Uint8Array) => Promise<Uint8Array>;
const nc = ((globalThis as { process?: { getBuiltinModule?(n: string): unknown } }).process?.getBuiltinModule?.('node:crypto') ?? null) as typeof NodeCrypto | null;
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, x => parseInt(x, 16));
const join = (a: Uint8Array, b: Uint8Array) => { const r = new Uint8Array(a.length + b.length); r.set(a); r.set(b, a.length); return r as Uint8Array<ArrayBuffer>; };
// PKCS#8 with the seed only, before the seed itself
const DSA_87 = bytes('3034020100300b060960864801650304031304228020'), KEM_1024 = bytes('3054020100300b060960864801650304040304428040');
const X_PRIVATE = bytes('302e020100300506032b656e04220420'), X_PUBLIC = bytes('302a300506032b656e032100');

/** Signing with ML-DSA-87 by a key from its 32-byte seed, or null. */
export function nativeDsa(seed: Uint8Array): ((m: Uint8Array) => Uint8Array) | null {
  try {
    const k = nc!.createPrivateKey({ key: join(DSA_87, seed) as never, format: 'der', type: 'pkcs8' });
    return m => new Uint8Array(nc!.sign(null, m, k));
  } catch { return null; }
}

/** Opening an ML-KEM-1024 capsule by a key from its 64-byte seed, or null. */
export async function nativeKem(seed: Uint8Array): Promise<Decap | null> {
  try {
    const s = crypto.subtle as unknown as { importKey(f: string, k: Uint8Array, a: unknown, e: boolean, u: string[]): Promise<unknown>; decapsulateBits(a: unknown, k: unknown, c: Uint8Array): Promise<ArrayBuffer> };
    const alg = { name: 'ML-KEM-1024' }, k = await s.importKey('pkcs8', join(KEM_1024, seed), alg, false, ['decapsulateBits']);
    return async c => new Uint8Array(await s.decapsulateBits(alg, k, c));
  } catch { return null; }
}

/** X25519 with this secret, or null. A point of a small order throws, as in JavaScript. */
export function nativeX25519(secret: Uint8Array): ((pub: Uint8Array) => Uint8Array) | null {
  try {
    const privateKey = nc!.createPrivateKey({ key: join(X_PRIVATE, secret) as never, format: 'der', type: 'pkcs8' });
    return p => {
      if (p.length !== 32) throw new Error('x25519: length');
      const r = new Uint8Array(nc!.diffieHellman({ privateKey, publicKey: nc!.createPublicKey({ key: join(X_PUBLIC, p) as never, format: 'der', type: 'spki' }) }));
      if (r.every(x => x === 0)) throw new Error('x25519: a point of a small order');
      return r;
    };
  } catch { return null; }
}
