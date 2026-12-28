// Private records when the journal is served (spec 02 §Private records, ADR 0029).
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, handleLogGet, createEnvelope, verifyChain, isRedacted, recordHeader, recordId, type SignedRecord } from '../src/index.ts';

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
    expect(s[1]).toEqual({ redacted: true, ...recordHeader(secret), sig: secret.sig });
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
    const forged = [{ ...recs[0]!, content: 'sha256:' + '0'.repeat(64) }, recs[1]];
    expect(verifyChain(forged).ok).toBe(false);                     // the author signed the header
    expect(verifyChain([{ ...recs[0]!, seq: 5 }, recs[1]]).ok).toBe(false);
    // the last record too: nothing after it confirms it, its own signature does
    expect(verifyChain([recs[0], { redacted: true, ...recordHeader(recs[1]!), prev: recordId(recs[1]!), sig: recs[1]!.sig }]).ok).toBe(false);
  });

  test('a public record cannot be hidden silently: only with the id of the court warrant it was removed under', async () => {
    const owner = generateKeyPair(), log = await Log.open(owner, new MemoryLogStorage());
    const r = await log.append({ type: 'demo.note', body: { n: 1 } }), stub = { redacted: true, ...recordHeader(r), sig: r.sig };
    expect(verifyChain([stub]).ok).toBe(false);
    expect(verifyChain([{ ...stub, removed: 'sha256:' + '1'.repeat(64) }]).ok).toBe(true);
    expect(verifyChain([{ ...stub, removed: 'because' }]).ok).toBe(false);
  });
});
