// A participant with a root key set signs events for many subscribers and still answers others.
import { expect, test } from 'bun:test';
import { ALL_SUBSCRIBERS, createEnvelope, createEnvelopeApart, MT_LOG_SUBSCRIBE, wsUrl, type Envelope, generateKeyPair, Log, MemoryLogStorage, serveParticipant, subscribeLog, verifyEnvelope } from '../src/index.ts';

test('a root signature made apart is valid; pushing to many does not stop the participant', async () => {
  const root = generateKeyPair({ root: true }), me = generateKeyPair();
  expect(verifyEnvelope(await createEnvelopeApart(root, { to: me.did, type: 'x', body: {} }), { self: me.did }).ok).toBe(true);
  const log = await Log.open(root, new MemoryLogStorage());
  const s = serveParticipant({ keys: root, handlers: {}, log, port: 0 }), url = `http://127.0.0.1:${s.port}`;
  let got = 0, all = () => {};
  const done = new Promise<void>(ok => { all = ok; });
  const subs = Array.from({ length: 5 }, () => subscribeLog(url, generateKeyPair(), root.did, { onRecords: r => { got += r.length; if (got === 5) all(); } }));
  await Promise.all(subs.map(x => x.ready));
  await log.append({ type: 'note', schema: null, body: { a: 1 }, visibility: 'public' });
  let longest = 0, over = false; void done.then(() => { over = true; });
  while (!over) { const t = performance.now(); await fetch(url + '/nothing'); longest = Math.max(longest, performance.now() - t); }
  expect(got).toBe(5);
  expect(longest).toBeLessThan(250);
  subs.forEach(x => x.close()); s.stop(true);
}, 30_000);

test('a new record is signed once for all subscribers; such a portion is refused outside a subscription', async () => {
  const author = generateKeyPair(), log = await Log.open(author, new MemoryLogStorage()), s = serveParticipant({ keys: author, handlers: {}, log, port: 0 }), url = `http://127.0.0.1:${s.port}`;
  const frames = [generateKeyPair(), generateKeyPair()].map(k => {
    const ws = new WebSocket(wsUrl(url)), got: Envelope[] = [], first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    ws.onopen = () => ws.send(JSON.stringify(createEnvelope(k, { to: author.did, type: MT_LOG_SUBSCRIBE, body: { from_seq: 0 } })));
    ws.onmessage = m => { got.push(JSON.parse(String(m.data))); (got.length === 1 ? first : second).resolve(); };
    return { k, ws, got, first: first.promise, second: second.promise };
  });
  await Promise.all(frames.map(f => f.first));
  await log.append({ type: 'note', schema: null, body: { a: 1 }, visibility: 'public' });
  await Promise.all(frames.map(f => f.second));
  const [a, b] = frames as [typeof frames[0], typeof frames[0]];
  expect([a.got[0]!.to, b.got[0]!.to] as string[]).toEqual([a.k.did, b.k.did]);
  expect(a.got[1]!.to).toBe(ALL_SUBSCRIBERS);
  expect(a.got[1]!.sig).toBe(b.got[1]!.sig);
  expect(verifyEnvelope(a.got[1], { self: a.k.did, subscribed: true }).ok).toBe(true);
  expect(verifyEnvelope(a.got[1], { self: a.k.did }).ok).toBe(false);
  expect(() => createEnvelope(author, { to: ALL_SUBSCRIBERS, type: 'node.quote', body: {} })).toThrow();
  frames.forEach(f => f.ws.close()); s.stop(true);
});

test('a subscription is ready only when the whole history is here, however many portions it takes', async () => {
  const author = generateKeyPair(), log = await Log.open(author, new MemoryLogStorage());
  for (let i = 0; i < 4; i++) await log.append({ type: 'note', schema: null, body: { i, text: 'x'.repeat(300_000) }, visibility: 'public' });
  const s = serveParticipant({ keys: author, handlers: {}, log, port: 0 });
  let got = 0;
  const sub = subscribeLog(`http://127.0.0.1:${s.port}`, generateKeyPair(), author.did, { onRecords: r => { got += r.length; } });
  await sub.ready;
  expect(got).toBe(4);
  sub.close(); s.stop(true);
});
