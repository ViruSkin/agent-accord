import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signRecord, verifyRecord, recordId, canonicalString } from '../src/index.ts';

const k = generateKeyPair();
const base = { seq: 0, prev: null, type: 'example.note', body: { a: 1 } } as const;

describe('record', () => {
  test('подписанная запись проверяется', () => {
    const r = signRecord(k, base);
    const res = verifyRecord(r);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.id).toBe(recordId(r));
  });

  test('порядок ключей не влияет на канон и id', () => {
    const r = signRecord(k, { ...base, body: { b: 2, a: 1 } });
    const shuffled = Object.fromEntries(Object.entries(r).reverse());
    expect(canonicalString(shuffled)).toBe(canonicalString(r));
    expect(verifyRecord(shuffled).ok).toBe(true);
  });

  test('изменение любого поля ломает подпись', () => {
    const r = signRecord(k, base);
    for (const patch of [{ body: { a: 2 } }, { type: 'example.other' }, { created_at: '2000-01-01T00:00:00Z' }, { visibility: 'private' }]) {
      expect(verifyRecord({ ...r, ...patch }).ok).toBe(false);
    }
  });

  test('структурные ошибки', () => {
    expect(() => signRecord(k, { ...base, seq: 1 })).toThrow(/prev/);
    expect(() => signRecord(k, { ...base, body: { x: 0.5 } })).toThrow(/целым/);
    expect(() => signRecord(k, { ...base, type: 'Bad Type' })).toThrow(/type/);
    const r = signRecord(k, base);
    expect(verifyRecord({ ...r, extra: true }).ok).toBe(false);
    expect(verifyRecord({ ...r, sig: 'AAAA' }).ok).toBe(false);
  });

  test('цепочка: prev ссылается на id предыдущей записи', () => {
    const r0 = signRecord(k, base);
    const r1 = signRecord(k, { seq: 1, prev: recordId(r0), type: 'example.note', body: null });
    expect(verifyRecord(r1).ok).toBe(true);
    expect(r1.prev).toBe(recordId(r0));
  });
});
