// A participant with a root key set signs events for many subscribers and still answers others.
import { expect, test } from 'bun:test';
import { createEnvelopeApart, generateKeyPair, Log, MemoryLogStorage, serveParticipant, subscribeLog, verifyEnvelope } from '../src/index.ts';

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
