// Private records when the journal is served (spec 02 §Private records, ADR 0029).
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, handleLogGet, createEnvelope, verifyChain, isRedacted, recordId, type SignedRecord } from '../src/index.ts';

describe('private records in a journal', () => {
  test('an outsider gets a placeholder in place of the record, the addressee gets the record; the chain is verified by both', async () => {
    const owner = generateKeyPair(), friend = generateKeyPair(), stranger = generateKeyPair();
    const log = await Log.open(owner, new MemoryLogStorage());
    await log.append({ type: 'demo.note', body: { text: 'for everyone' } });
    const secret = await log.append({ type: 'demo.note', body: { text: 'only for a friend' }, visibility: { to: [friend.did] } });
    await log.append({ type: 'demo.note', body: { text: 'a draft for myself' }, visibility: 'private' });
    await log.append({ type: 'demo.note', body: { text: 'for everyone again' } });
    const read = async (who: typeof owner) => (await handleLogGet(owner, log, createEnvelope(who, { to: owner.did, type: 'accord.log.get', body: { from_seq: 0 } }))).body as unknown as { records: unknown[] };
    const s = (await read(stranger)).records, f = (await read(friend)).records;
    expect(s.map(isRedacted)).toEqual([false, true, true, false]);
    expect(f.map(isRedacted)).toEqual([false, false, true, false]);
    expect(JSON.stringify(s)).not.toContain('only for a friend');
    expect(s[1]).toEqual({ v: 0, redacted: true, author: owner.did, seq: 1, prev: recordId((await log.get(0))!), id: recordId(secret) });
    const head = await log.head();
    expect(verifyChain(s)).toEqual({ ok: true, head });
    expect(verifyChain(f)).toEqual({ ok: true, head });
  });

  test('a substituted placeholder breaks the chain', async () => {
    const owner = generateKeyPair(), stranger = generateKeyPair();
    const log = await Log.open(owner, new MemoryLogStorage());
    await log.append({ type: 'demo.note', body: { n: 1 }, visibility: 'private' });
    await log.append({ type: 'demo.note', body: { n: 2 } });
    const recs = ((await handleLogGet(owner, log, createEnvelope(stranger, { to: owner.did, type: 'accord.log.get', body: {} }))).body as unknown as { records: SignedRecord[] }).records;
    const forged = [{ ...recs[0]!, id: 'sha256:' + '0'.repeat(64) }, recs[1]];
    expect(verifyChain(forged).ok).toBe(false);                     // the next record signed the real id
    expect(verifyChain([{ ...recs[0]!, seq: 5 }, recs[1]]).ok).toBe(false);
  });
});
