import { describe, expect, test } from 'bun:test';
import { generateKeyPair, keyPairFromSeed, signBytes, verifyBytes, isDid, didOf, keySetErrors, isRootKeySet, kemEncap, kemDecap, kemOpen, viewDecap, viewEncap, viewOpen, viewPair, toHex, utf8 } from '../src/index.ts';

describe('identity', () => {
  test('the did is the hash of the key set; the set has classical and post-quantum keys', () => {
    const k = generateKeyPair();
    expect(k.did.startsWith('did:accord:z')).toBe(true);
    expect(didOf(k.keyset)).toBe(k.did);
    expect(keySetErrors(k.keyset)).toEqual([]);
    expect(k.keyset.sign.map(x => x.alg)).toEqual(['ed25519', 'ml-dsa-87']);
    expect(k.keyset.kem.map(x => x.alg)).toEqual(['x25519', 'ml-kem-1024']);
    expect(isRootKeySet(k.keyset)).toBe(false);
  });

  test('the same seed gives the same set; the next set is announced in advance', () => {
    const seed = new Uint8Array(32).fill(7);
    const a = keyPairFromSeed(seed), b = keyPairFromSeed(seed);
    expect(a.did).toBe(b.did);
    expect(a.keyset.next).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(keyPairFromSeed(seed, { root: true }).did).not.toBe(a.did);
  });

  test('a signature is verified and breaks on a change', () => {
    const k = generateKeyPair();
    const msg = utf8('größe');
    const sig = signBytes(k, msg);
    expect(verifyBytes(k.did, sig, msg, { live: true })).toBe(true);
    expect(verifyBytes(k.did, sig, utf8('größe!'), { live: true })).toBe(false);
    expect(verifyBytes(generateKeyPair().did, sig, msg, { live: true })).toBe(false);
  });

  test('a signature holds while ALL keys match: damage to any part breaks it', () => {
    const k = generateKeyPair(), msg = utf8('x'), sig = signBytes(k, msg);
    for (const at of [10, sig.length - 3000, sig.length - 10]) { const s = sig.slice(); s[at] = s[at]! ^ 1; expect(verifyBytes(k.did, s, msg, { live: true })).toBe(false); }
    // a signature by the classical keys alone (as if the post-quantum part were cut off) is not accepted
    expect(verifyBytes(k.did, sig.slice(0, sig.length - 4627 - 4), msg, { live: true })).toBe(false);
  });

  test('a set without post-quantum keys is not accepted', () => {
    const k = generateKeyPair();
    expect(keySetErrors({ ...k.keyset, sign: k.keyset.sign.slice(0, 1) }).length).toBeGreaterThan(0);
    expect(keySetErrors({ ...k.keyset, kem: k.keyset.kem.slice(0, 1) }).length).toBeGreaterThan(0);
  });

  test('a root set also signs with SLH-DSA', () => {
    const r = generateKeyPair({ root: true }), msg = utf8('accreditation');
    expect(isRootKeySet(r.keyset)).toBe(true);
    expect(verifyBytes(r.did, signBytes(r, msg), msg, { live: true })).toBe(true);
  });

  test('hybrid key agreement: the sender and the recipient share one secret', () => {
    const k = generateKeyPair();
    const { capsule, key } = kemEncap(k.did, 't');
    expect(toHex(kemDecap(k, capsule, 't'))).toBe(toHex(key));
    expect(toHex(kemDecap(generateKeyPair(), capsule, 't'))).not.toBe(toHex(key));
  });

  test('the platform\'s own cryptography opens the same as JavaScript, a foreign capsule included', async () => {
    const k = generateKeyPair(), other = generateKeyPair(), v = viewPair(new Uint8Array(32).fill(7));
    const a = kemEncap(k.did, 't'), b = viewEncap(v.pub, 't');
    expect(toHex(await kemOpen(k, a.capsule, 't'))).toBe(toHex(a.key));
    expect(toHex(await kemOpen(other, a.capsule, 't'))).toBe(toHex(kemDecap(other, a.capsule, 't')));
    expect(toHex(await viewOpen(v, b.capsule, 't'))).toBe(toHex(b.key));
    expect(toHex(await viewOpen(v, a.capsule, 't'))).toBe(toHex(viewDecap(v, a.capsule, 't')));
    await expect(kemOpen(k, { ...a.capsule, epk: 'A'.repeat(43) }, 't')).rejects.toThrow();
  });

  test('invalid dids are rejected', () => {
    expect(isDid('did:accord:zäöü')).toBe(false);
    expect(isDid('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK')).toBe(false);
    expect(isDid(42)).toBe(false);
  });
});
