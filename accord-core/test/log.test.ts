import { describe, expect, test } from 'bun:test';
import { Log, MemoryLogStorage, verifyChain, detectFork, isForkProof, findFork, asForkProof, generateKeyPair, signRecord, recordId } from '../src/index.ts';

const note = (text: string) => ({ type: 'example.note', body: { text } });

describe('Log', () => {
  test('сам ставит seq и prev', async () => {
    const k = generateKeyPair();
    const log = await Log.open(k, new MemoryLogStorage());
    const a = await log.append(note('a'));
    const b = await log.append(note('b'));
    expect([a.seq, a.prev]).toEqual([0, null]);
    expect([b.seq, b.prev]).toEqual([1, recordId(a)]);
    expect(await log.head()).toEqual({ author: k.did, seq: 1, id: recordId(b) });
  });

  test('параллельные append не создают одинаковых seq', async () => {
    const log = await Log.open(generateKeyPair(), new MemoryLogStorage());
    await Promise.all(Array.from({ length: 20 }, (_, i) => log.append(note(String(i)))));
    const all = await log.list();
    expect(all.map(r => r.seq)).toEqual([...Array(20).keys()]);
    expect(verifyChain(all).ok).toBe(true);
  });

  test('чужим ключом журнал не открыть', async () => {
    const st = new MemoryLogStorage();
    await (await Log.open(generateKeyPair(), st)).append(note('x'));
    await expect(Log.open(generateKeyPair(), st)).rejects.toThrow(/принадлежит/);
  });
});

describe('verifyChain', () => {
  const k = generateKeyPair();
  const chain = async (n: number) => {
    const log = await Log.open(k, new MemoryLogStorage());
    for (let i = 0; i < n; i++) await log.append(note(String(i)));
    return log.list();
  };

  test('целая цепочка', async () => {
    const res = verifyChain(await chain(5));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.head?.seq).toBe(4);
  });

  test('продолжение от известной головы', async () => {
    const all = await chain(5);
    const first = verifyChain(all.slice(0, 3));
    if (!first.ok || !first.head) throw new Error('ожидалась корректная цепочка');
    expect(verifyChain(all.slice(3), first.head).ok).toBe(true);
    expect(verifyChain(all.slice(4), first.head).ok).toBe(false); // пропуск seq 3
  });

  test('пропуск, перестановка, чужой автор', async () => {
    const all = await chain(4);
    expect(verifyChain([all[0], all[2], all[3]]).ok).toBe(false);
    expect(verifyChain([all[1], all[0]]).ok).toBe(false);
    const other = signRecord(generateKeyPair(), { seq: 4, prev: recordId(all[3]!), ...note('чужая') });
    expect(verifyChain([...all, other]).ok).toBe(false);
  });

  test('подмена записи в середине ломает следующую ссылку', async () => {
    const all = await chain(3);
    const forged = signRecord(k, { seq: 1, prev: recordId(all[0]!), ...note('другая история') });
    const res = verifyChain([all[0], forged, all[2]]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0]?.error).toMatch(/prev/);
  });
});

describe('detectFork', () => {
  test('две разные записи с одним seq — развилка', () => {
    const k = generateKeyPair();
    const a = signRecord(k, { seq: 0, prev: null, ...note('версия для одних') });
    const b = signRecord(k, { seq: 0, prev: null, ...note('версия для других') });
    const proof = detectFork(a, b);
    expect(proof?.seq).toBe(0);
    expect(isForkProof(proof!)).toBe(true);
    expect(detectFork(a, a)).toBeNull();
    expect(detectFork(a, signRecord(generateKeyPair(), { seq: 0, prev: null, ...note('x') }))).toBeNull();
  });

  test('findFork: известная запись против журнала сейчас; asForkProof не верит подписи «на слово»', () => {
    const k = generateKeyPair();
    const a0 = signRecord(k, { seq: 0, prev: null, ...note('a') });
    const a1 = signRecord(k, { seq: 1, prev: recordId(a0), ...note('b') });
    const b1 = signRecord(k, { seq: 1, prev: recordId(a0), ...note('b другая') });
    expect(findFork([a0, a1], [a0, a1])).toBeNull();
    const f = findFork([a0, a1], [a0, b1])!;
    expect(f.seq).toBe(1);
    expect(asForkProof(f)).not.toBeNull();
    expect(asForkProof({ ...f, seq: 0 })).toBeNull();
    expect(asForkProof({ ...f, records: [a1, { ...b1, body: { text: 'подмена' } }] })).toBeNull();
    expect(asForkProof('x')).toBeNull();
  });
});
