// Test vectors that are added without touching the earlier ones: sealed data and a root key set. bun scripts/gen-vectors-sealed.ts
import { writeFileSync } from 'node:fs';
import { keyPairFromSeed, seal, signBytes, toB64u, toHex, utf8, type Json } from '../src/index.ts';

const dir = new URL('../../accord-protocol/test-vectors/v0/', import.meta.url), seed = (n: number) => new Uint8Array(32).fill(n);
const save = (n: string, x: unknown) => writeFileSync(new URL(n, dir), JSON.stringify(x, null, 2) + '\n');
const a = keyPairFromSeed(seed(71)), b = keyPairFromSeed(seed(72)), other = keyPairFromSeed(seed(73)), value: Json = { address: '1 Central St', floor: 3, note: 'ключ · 鍵' };
save('sealed.json', { description: 'Accord: data sealed for two recipients (spec/04-negotiation.md §Private terms). Each of the two opens it with its own seed and gets value; the third does not.',
  keys: [a, b, other].map(k => ({ seed_hex: toHex(k.secretKey), did: k.did, keyset: k.keyset })), value, sealed: await seal(value, [a.did, b.did]), opens: [true, true, false] });
const root = keyPairFromSeed(seed(74), { root: true }), m = utf8('accord/test\nroot'), sig = signBytes(root, m), bad = Uint8Array.from(sig);
bad[bad.length - 1000]! ^= 1;
save('root-signature.json', { description: 'Accord: a signature by a root key set: Ed25519, ML-DSA-87 and SLH-DSA-SHA2-256f (spec/01-identity.md §Signature). All three MUST verify.',
  seed_hex: toHex(root.secretKey), did: root.did, keyset: root.keyset, message_hex: toHex(m), signature: toB64u(sig), invalid: [{ reason: 'the SLH-DSA signature is spoiled, the other two are right', signature: toB64u(bad) }] });
