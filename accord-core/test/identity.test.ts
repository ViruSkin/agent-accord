import { describe, expect, test } from 'bun:test';
import { generateKeyPair, keyPairFromSeed, signBytes, verifyBytes, isDid, didOf, keySetErrors, isRootKeySet, kemEncap, kemDecap, toHex, utf8 } from '../src/index.ts';

describe('identity', () => {
  test('did — хеш набора ключей; в наборе классика и постквантовые', () => {
    const k = generateKeyPair();
    expect(k.did.startsWith('did:accord:z')).toBe(true);
    expect(didOf(k.keyset)).toBe(k.did);
    expect(keySetErrors(k.keyset)).toEqual([]);
    expect(k.keyset.sign.map(x => x.alg)).toEqual(['ed25519', 'ml-dsa-87']);
    expect(k.keyset.kem.map(x => x.alg)).toEqual(['x25519', 'ml-kem-1024']);
    expect(isRootKeySet(k.keyset)).toBe(false);
  });

  test('одинаковый seed — одинаковый набор; следующий набор объявлен заранее', () => {
    const seed = new Uint8Array(32).fill(7);
    const a = keyPairFromSeed(seed), b = keyPairFromSeed(seed);
    expect(a.did).toBe(b.did);
    expect(a.keyset.next).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(keyPairFromSeed(seed, { root: true }).did).not.toBe(a.did);
  });

  test('подпись проверяется и ломается при изменении', () => {
    const k = generateKeyPair();
    const msg = utf8('привет');
    const sig = signBytes(k, msg);
    expect(verifyBytes(k.did, sig, msg)).toBe(true);
    expect(verifyBytes(k.did, sig, utf8('привет!'))).toBe(false);
    expect(verifyBytes(generateKeyPair().did, sig, msg)).toBe(false);
  });

  test('подпись держится, пока сходятся ВСЕ ключи: порча любой части ломает её', () => {
    const k = generateKeyPair(), msg = utf8('x'), sig = signBytes(k, msg);
    for (const at of [10, sig.length - 3000, sig.length - 10]) { const s = sig.slice(); s[at] = s[at]! ^ 1; expect(verifyBytes(k.did, s, msg)).toBe(false); }
    // подпись одной лишь классикой (как было бы, если обрезать постквантовую часть) не принимается
    expect(verifyBytes(k.did, sig.slice(0, sig.length - 4627 - 4), msg)).toBe(false);
  });

  test('набор без постквантовых ключей не принимается', () => {
    const k = generateKeyPair();
    expect(keySetErrors({ ...k.keyset, sign: k.keyset.sign.slice(0, 1) }).length).toBeGreaterThan(0);
    expect(keySetErrors({ ...k.keyset, kem: k.keyset.kem.slice(0, 1) }).length).toBeGreaterThan(0);
  });

  test('корневой набор подписывает ещё и SLH-DSA', () => {
    const r = generateKeyPair({ root: true }), msg = utf8('аккредитация');
    expect(isRootKeySet(r.keyset)).toBe(true);
    expect(verifyBytes(r.did, signBytes(r, msg), msg)).toBe(true);
  });

  test('гибридное согласование ключа: секрет один у отправителя и получателя', () => {
    const k = generateKeyPair();
    const { capsule, key } = kemEncap(k.did, 't');
    expect(toHex(kemDecap(k, capsule, 't'))).toBe(toHex(key));
    expect(toHex(kemDecap(generateKeyPair(), capsule, 't'))).not.toBe(toHex(key));
  });

  test('некорректные did отклоняются', () => {
    expect(isDid('did:accord:zабв')).toBe(false);
    expect(isDid('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK')).toBe(false);
    expect(isDid(42)).toBe(false);
  });
});
