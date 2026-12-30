// The public view: anybody looks, nobody changes; a light stream, and what is needed however long ago it was.
import { expect, test, afterAll } from 'bun:test';
import { startHub } from '../src/hub.ts';
import type { ViewerMessage } from '../src/types.ts';

const hub = startHub({ port: 0, maxEvents: 40, public: { port: 0, maxViewers: 1, snapshotEvents: 10 } });
afterAll(() => hub.stop());
const long = 'x'.repeat(5000), me = 'did:accord:z1';
const env = (id: string, type: string, body: unknown) => ({ type: 'tap', event: { at: new Date().toISOString(), seen_by: me, dir: 'in', channel: 'ws', envelope: { v: 0, id, from: me, to: me, type, created_at: '', body, sig: long } } });

test('without a token; signatures and ciphertext are cut; the catalog stays; no way in for sources; viewers are limited', async () => {
  const tap = new WebSocket(hub.tapUrl); await new Promise(r => { tap.onopen = r; });
  const last = new Promise<void>(r => { const off = hub.onEvent(e => { if (e.envelope?.id === 'e59') { off(); r(); } }); });
  tap.send(JSON.stringify({ type: 'tap', event: { at: '', seen_by: me, dir: 'record', channel: 'log', record: { author: me, seq: 1, type: 'commerce.listing', body: { product_code: 'p1' }, sig: long } } }));
  for (let i = 0; i < 60; i++) tap.send(JSON.stringify(env(`e${i}`, 'node.quote', { ct: long, n: i })));
  await last;
  expect(hub.events().at(-1)!.envelope!.sig.length).toBeLessThan(40);                                    // the hub itself keeps no signatures
  expect((hub.events().at(-1)!.envelope!.body as { ct: string }).ct).toBe(long);                         // but can still open what is sealed

  const at = hub.publicUrl!, ws = new WebSocket(at.replace('http', 'ws') + '/live'), got: ViewerMessage[] = [];
  const next = () => new Promise<ViewerMessage>(r => { ws.onmessage = m => { got.push(JSON.parse(String(m.data))); r(got.at(-1)!); }; });
  const snap = await next();
  if (snap.type !== 'snapshot') throw new Error(snap.type);
  expect(snap.events.length).toBe(11);
  expect(snap.events[0]!.record!.type).toBe('commerce.listing');
  expect(JSON.stringify(snap)).not.toContain(long);
  const live = next();
  tap.send(JSON.stringify(env('new', 'node.quote', { ct: long })));
  const e = await live;
  expect(e.type === 'event' && e.event.envelope!.id).toBe('new');
  const answer = next();
  ws.send('{"type":"tap","event":{"envelope":{"id":"evil"}}}'); ws.send('{"type":"reveal","seq":1}');
  expect((await answer).type).toBe('revealed');
  expect(hub.events().some(x => x.envelope?.id === 'evil')).toBe(false);

  expect((await fetch(at + '/live')).status).toBe(503);
  for (const p of ['/tap', '/events', '/registry', '/%2e%2e/src/hub.ts']) expect((await fetch(at + p)).status).toBe(404);
  expect((await fetch(at + '/', { method: 'POST' })).status).toBe(405);
  tap.close(); ws.close();
});
