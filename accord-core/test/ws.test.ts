import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync, mkdirSync } from 'node:fs';
import { generateKeyPair, Log, MemoryLogStorage, FileLogStorage, serveParticipant, subscribeLog, type SignedRecord } from '../src/index.ts';

const dir = new URL('../.test-data/ws/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
const stops: { stop(f?: boolean): void }[] = [];
afterAll(() => { stops.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); });

/** Collector of subscription records: waits for the required number of records — by event, without checking in a loop. */
function collector() {
  const got: SignedRecord[] = [];
  const waiters: { n: number; res: () => void }[] = [];
  const push = (r: SignedRecord[]) => { got.push(...r); for (const w of [...waiters]) if (got.length >= w.n) { waiters.splice(waiters.indexOf(w), 1); w.res(); } };
  const until = (n: number) => got.length >= n ? Promise.resolve() : new Promise<void>(res => waiters.push({ n, res }));
  return { got, push, until };
}

describe('journal subscription over WebSocket', () => {
  test('empty journal: the subscription is ready, the first record arrives', async () => {
    const k = generateKeyPair(), me = generateKeyPair();
    const log = await Log.open(k, new MemoryLogStorage());
    const srv = serveParticipant({ keys: k, handlers: {}, log, port: 0 }); stops.push(srv);
    const col = collector(); const got = col.got;
    const sub = subscribeLog(`http://127.0.0.1:${srv.port}`, me, k.did, { onRecords: col.push });
    await sub.ready;
    expect(got).toEqual([]);
    await log.append({ type: 'demo.note', body: 'x' });
    await col.until(1);
    sub.close();
  });

  test('a long history comes in several portions, each within the envelope limit, all for our subscription', async () => {
    const k = generateKeyPair(), me = generateKeyPair();
    const log = await Log.open(k, new MemoryLogStorage());
    for (let i = 0; i < 12; i++) await log.append({ type: 'demo.note', body: 'x'.repeat(200_000) + i });
    const srv = serveParticipant({ keys: k, handlers: {}, log, port: 0 }); stops.push(srv);
    const col = collector(); let batches = 0;
    const sub = subscribeLog(`http://127.0.0.1:${srv.port}`, me, k.did, { onRecords: r => { batches++; col.push(r); } });
    await col.until(12);
    expect(batches).toBeGreaterThan(1);
    expect(sub.head()?.seq).toBe(11);
    sub.close();
  });

  test('history and new records arrive at once', async () => {
    const k = generateKeyPair(), me = generateKeyPair();
    const log = await Log.open(k, new MemoryLogStorage());
    await log.append({ type: 'demo.note', body: 1 });
    const srv = serveParticipant({ keys: k, handlers: {}, log, port: 0 }); stops.push(srv);
    const col = collector(); const got = col.got;
    const sub = subscribeLog(`http://127.0.0.1:${srv.port}`, me, k.did, { onRecords: col.push });
    await sub.ready;
    expect(got.map(r => r.body)).toEqual([1]);
    await log.append({ type: 'demo.note', body: 2 });
    await col.until(2);
    expect(sub.head()?.seq).toBe(1);
    sub.close();
  });

  test('a record from another process (the journal file) arrives too', async () => {
    const k = generateKeyPair(), me = generateKeyPair();
    const path = dir + 'log.jsonl';
    const log = await Log.open(k, new FileLogStorage(path));
    await log.append({ type: 'demo.note', body: 'a' });
    const srv = serveParticipant({ keys: k, handlers: {}, log, logFile: path, port: 0 }); stops.push(srv);
    const col = collector(); const got = col.got;
    const sub = subscribeLog(`http://127.0.0.1:${srv.port}`, me, k.did, { onRecords: col.push });
    await sub.ready;
    // "another process": its own Log object on the same file
    const other = await Log.open(k, new FileLogStorage(path));
    await other.append({ type: 'demo.note', body: 'b' });
    await col.until(2);
    expect(got.map(r => r.body)).toEqual(['a', 'b']);
    sub.close();
  });

  test('subscription from a known head — only the continuation', async () => {
    const k = generateKeyPair(), me = generateKeyPair();
    const log = await Log.open(k, new MemoryLogStorage());
    await log.append({ type: 'demo.note', body: 1 });
    const h = await log.head();
    await log.append({ type: 'demo.note', body: 2 });
    const srv = serveParticipant({ keys: k, handlers: {}, log, port: 0 }); stops.push(srv);
    const col = collector(); const got = col.got;
    const sub = subscribeLog(`http://127.0.0.1:${srv.port}`, me, k.did, { anchor: h!, onRecords: col.push });
    await sub.ready;
    expect(got.map(r => r.body)).toEqual([2]);
    sub.close();
  });
});
