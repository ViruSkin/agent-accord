import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync, mkdirSync } from 'node:fs';
import { keepTrying, closeOnSilence, subscribeStream, generateKeyPair, Log, MemoryLogStorage, FileLogStorage, serveParticipant, subscribeLog, type SignedRecord } from '../src/index.ts';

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
  test('the other side has moved: the subscription goes on at the new address, also if it had moved before the first connection', async () => {
    const k = generateKeyPair(), me = generateKeyPair(), log = await Log.open(k, new MemoryLogStorage());
    const start = () => { const s = serveParticipant({ keys: k, handlers: {}, log, port: 0 }); stops.push(s); return s; };
    const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`, first = start(), col = collector();
    let now = first;
    const sub = subscribeLog(url(first), me, k.did, { keep: true, at: async () => url(now), onRecords: col.push });
    await sub.ready;
    now = start(); first.stop(true);
    await log.append({ type: 'demo.note', body: 'after the move' });
    await col.until(1);
    const late = collector(), sub2 = subscribeLog(url(first), me, k.did, { keep: true, at: async () => url(now), onRecords: late.push });
    await sub2.ready;
    expect(late.got.length).toBe(1);
    // nobody anywhere: it says so instead of trying for ever
    now.stop(true);
    await expect(subscribeLog(url(first), me, k.did, { keep: true, at: async () => url(now), onRecords: () => {} }).ready).rejects.toThrow('closed');
    sub.close(); sub2.close();
  });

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

  test('while a new record is being signed for many subscribers, the others are answered', async () => {
    const k = generateKeyPair({ root: true }), log = await Log.open(k, new MemoryLogStorage());
    const srv = serveParticipant({ keys: k, handlers: {}, log, port: 0, routes: { '/ping': () => new Response('pong') } }); stops.push(srv);
    const url = `http://127.0.0.1:${srv.port}`, n = 8;
    let got = 0, all!: () => void; const done = new Promise<void>(r => { all = r; });
    const subs = Array.from({ length: n }, () => subscribeLog(url, generateKeyPair(), k.did, { onRecords: r => { got += r.length; if (got === n) all(); } }));
    await Promise.all(subs.map(s => s.ready));
    await log.append({ type: 'demo.note', body: 1 });
    expect(await (await fetch(url + '/ping')).text()).toBe('pong');
    expect(got).toBeLessThan(n);
    await done;
    subs.forEach(s => s.close());
  }, 30_000);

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

describe('a held subscription', () => {
  test('the server went away and came back: the journal continues with what was missed, an event stream subscribes again', async () => {
    const k = generateKeyPair(), me = generateKeyPair();
    const log = await Log.open(k, new MemoryLogStorage());
    let n = 0;
    const streams = { 'demo.watch': (_e: unknown, send: (t: string, b: number) => void) => { send('demo.state', ++n); } } as never;
    const start = (port: number) => serveParticipant({ keys: k, handlers: {}, log, port, streams });
    let srv = start(0); const port = srv.port!, url = `http://127.0.0.1:${port}`;
    const col = collector(), seen: string[] = [];
    let again!: () => void; const back = new Promise<void>(r => { again = r; });
    const a = subscribeLog(url, me, k.did, { keep: true, onRecords: col.push, onClose: () => seen.push('closed') });
    const b = subscribeStream(url, me, k.did, 'demo.watch', null, { keep: true, onEvent: e => seen.push(String(e.body)), onDown: () => seen.push('down'), onUp: () => { if (n > 1) again(); } });
    await Promise.all([a.ready, b.ready]);
    srv.stop(true);
    await log.append({ type: 'demo.note', body: 'while away' });
    srv = start(port); stops.push(srv);
    await Promise.all([col.until(1), back]);
    expect(col.got[0]!.body).toBe('while away');
    expect(seen).toEqual(['1', 'down', '2']);
    a.close(); b.close();
  });

  test('refused by the other side — no more attempts; offline from the start — gets through when it appears', async () => {
    const k = generateKeyPair(), me = generateKeyPair();
    let tries = 0;
    const streams = { 'demo.no': () => { tries++; throw new Error('no'); }, 'demo.yes': (_e: unknown, send: (t: string, b: null) => void) => { send('demo.state', null); } } as never;
    const probe = Bun.serve({ port: 0, fetch: () => new Response('') }); const port = probe.port!; await probe.stop(true);
    let got!: () => void; const event = new Promise<void>(r => { got = r; });
    const c = subscribeStream(`http://127.0.0.1:${port}`, me, k.did, 'demo.yes', null, { keep: 'always', onEvent: () => got() });
    await expect(c.ready).rejects.toThrow('closed');
    const srv = serveParticipant({ keys: k, handlers: {}, port, streams }); stops.push(srv);
    await event; c.close();
    let end!: () => void; const ended = new Promise<void>(r => { end = r; });
    subscribeStream(`http://127.0.0.1:${port}`, me, k.did, 'demo.no', null, { keep: 'always', onEvent: () => {}, onClose: () => end() });
    await ended;
    expect(tries).toBe(1);
  });

  test('silence: the other side stopped answering without closing the connection', async () => {
    const srv = Bun.serve({ port: 0, fetch: (r, s) => s.upgrade(r) ? undefined : new Response(''), websocket: { open(ws) { ws.ping(); }, message() {} } });
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}`);
    closeOnSilence(ws, 200);
    await new Promise(r => { ws.onclose = r; });
    await srv.stop(true);
  });
});

describe('keepTrying', () => {
  const pause = () => 1;
  test('again until it gets through; a hopeless error or stop() ends it', async () => {
    let n = 0;
    await new Promise<void>(done => { keepTrying(async () => { if (++n < 3) throw new Error('out of reach'); done(); }, { pause }); });
    expect(n).toBe(3);

    let refused = 0;
    await keepTrying(async () => { refused++; throw new Error('no'); }, { pause, hopeless: () => true }).first;
    let stopped = 0;
    const k = keepTrying(async () => { stopped++; throw new Error('out of reach'); }, { pause: () => 5 });
    await k.first; k.stop();
    await new Promise(r => setTimeout(r, 30));
    expect([refused, stopped]).toEqual([1, 1]);
  });
});
