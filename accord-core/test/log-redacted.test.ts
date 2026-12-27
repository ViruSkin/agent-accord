// Закрытые записи в выдаче журнала (spec 02 §Закрытые записи, ADR 0029).
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, handleLogGet, createEnvelope, verifyChain, isRedacted, recordId, type SignedRecord } from '../src/index.ts';

describe('закрытые записи в журнале', () => {
  test('чужому — заглушка на месте записи, адресату — сама запись; цепочка проверяется у обоих', async () => {
    const owner = generateKeyPair(), friend = generateKeyPair(), stranger = generateKeyPair();
    const log = await Log.open(owner, new MemoryLogStorage());
    await log.append({ type: 'demo.note', body: { text: 'для всех' } });
    const secret = await log.append({ type: 'demo.note', body: { text: 'только другу' }, visibility: { to: [friend.did] } });
    await log.append({ type: 'demo.note', body: { text: 'черновик для себя' }, visibility: 'private' });
    await log.append({ type: 'demo.note', body: { text: 'снова для всех' } });
    const read = async (who: typeof owner) => (await handleLogGet(owner, log, createEnvelope(who, { to: owner.did, type: 'accord.log.get', body: { from_seq: 0 } }))).body as unknown as { records: unknown[] };
    const s = (await read(stranger)).records, f = (await read(friend)).records;
    expect(s.map(isRedacted)).toEqual([false, true, true, false]);
    expect(f.map(isRedacted)).toEqual([false, false, true, false]);
    expect(JSON.stringify(s)).not.toContain('только другу');
    expect(s[1]).toEqual({ v: 0, redacted: true, author: owner.did, seq: 1, prev: recordId((await log.get(0))!), id: recordId(secret) });
    const head = await log.head();
    expect(verifyChain(s)).toEqual({ ok: true, head });
    expect(verifyChain(f)).toEqual({ ok: true, head });
  });

  test('подменённая заглушка ломает цепочку', async () => {
    const owner = generateKeyPair(), stranger = generateKeyPair();
    const log = await Log.open(owner, new MemoryLogStorage());
    await log.append({ type: 'demo.note', body: { n: 1 }, visibility: 'private' });
    await log.append({ type: 'demo.note', body: { n: 2 } });
    const recs = ((await handleLogGet(owner, log, createEnvelope(stranger, { to: owner.did, type: 'accord.log.get', body: {} }))).body as unknown as { records: SignedRecord[] }).records;
    const forged = [{ ...recs[0]!, id: 'sha256:' + '0'.repeat(64) }, recs[1]];
    expect(verifyChain(forged).ok).toBe(false);                     // следующая запись подписала настоящий id
    expect(verifyChain([{ ...recs[0]!, seq: 5 }, recs[1]]).ok).toBe(false);
  });
});
