// Проверка по эталонным примерам из aox-protocol. spec: 02
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fromHex, toHex, keyPairFromSeed, recordSigningBytes, verifyRecord, canonicalString, type SignedRecord } from '../src/index.ts';

const path = process.env.AOX_VECTORS ?? fileURLToPath(new URL('../../aox-protocol/test-vectors/v0/records.json', import.meta.url));
const present = existsSync(path);
if (!present) console.warn(`эталонные примеры не найдены: ${path} — тесты пропущены`);

describe.skipIf(!present)('эталонные примеры v0', () => {
  const v = present ? JSON.parse(readFileSync(path, 'utf8')) : { keys: [], valid: [], invalid: [] };

  test('ключи выводятся из seed', () => {
    for (const k of v.keys) {
      const kp = keyPairFromSeed(fromHex(k.seed_hex));
      expect(toHex(kp.publicKey)).toBe(k.public_key_hex);
      expect(kp.did).toBe(k.did);
    }
  });

  test('корректные записи: байты подписи, канон, id', () => {
    for (const c of v.valid) {
      const r = c.record as SignedRecord;
      expect(toHex(recordSigningBytes(r))).toBe(c.signing_input_hex);
      expect(canonicalString(r)).toBe(c.canonical);
      const res = verifyRecord(r);
      expect(res).toEqual({ ok: true, id: c.id });
    }
  });

  test('некорректные записи отклоняются', () => {
    for (const c of v.invalid) expect(verifyRecord(c.record).ok).toBe(false);
  });
});
