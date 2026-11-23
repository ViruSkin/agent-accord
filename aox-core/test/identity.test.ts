import { describe, expect, test } from 'bun:test';
import { didFromPublicKey, generateKeyPair, keyPairFromSeed, publicKeyFromDid, signBytes, verifyBytes, isDid, utf8 } from '../src/index.ts';

describe('identity', () => {
  test('did:key туда и обратно', () => {
    const k = generateKeyPair();
    expect(k.did.startsWith('did:key:z6Mk')).toBe(true); // так выглядит любой did:key Ed25519
    expect(publicKeyFromDid(k.did)).toEqual(k.publicKey);
    expect(didFromPublicKey(k.publicKey)).toBe(k.did);
  });

  test('одинаковый seed — одинаковый ключ', () => {
    const seed = new Uint8Array(32).fill(7);
    expect(keyPairFromSeed(seed).did).toBe(keyPairFromSeed(seed).did);
  });

  test('подпись проверяется и ломается при изменении', () => {
    const k = generateKeyPair();
    const msg = utf8('привет');
    const sig = signBytes(k.secretKey, msg);
    expect(verifyBytes(k.did, sig, msg)).toBe(true);
    expect(verifyBytes(k.did, sig, utf8('привет!'))).toBe(false);
    expect(verifyBytes(generateKeyPair().did, sig, msg)).toBe(false);
  });

  test('некорректные did отклоняются', () => {
    expect(isDid('did:key:zабв')).toBe(false);
    expect(isDid('did:web:example.org')).toBe(false);
    expect(isDid(42)).toBe(false);
  });
});
