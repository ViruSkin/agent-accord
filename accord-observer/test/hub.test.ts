// The observer hub on a live simulated world: everything the participants send and record reaches the hub.
import { expect, test, beforeAll, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import type { HashId } from 'accord-core';
import { startHub } from '../src/hub.ts';
import type { ViewerMessage } from '../src/types.ts';
import { generateWorld } from '../../accord-sim/src/spec.ts';
import { startSimWorld, type SimWorld } from '../../accord-sim/src/world.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { WorldStore } from '../web/src/lib/store.ts';
import { describe as label } from '../web/src/lib/labels.ts';

const dir = new URL('../.test-data/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const record = dir + 'rec.jsonl';
const hub = startHub({ port: 0, record });
let w: SimWorld;
let deal: HashId;

beforeAll(async () => {
  w = await startSimWorld(generateWorld({ seed: 42 }), { dir: dir + 'world', observer: hub.tapUrl });
  const b = w.buyers[0]!;
  const r = await buy(b.agent, { query: { schema: 'goods', type: 'commerce.listing', filters: [{ path: 'category', op: 'eq', value: 'electronics.audio' }] }, quantity: 1,
    zone: b.spec.zone, address: b.spec.address, chain: w.chain, arbiters: b.arbiters });
  expect(r.ok).toBe(true);
  deal = r.agreementId as HashId;
}, 120_000);
afterAll(() => { w?.stop(); hub.stop(); rmSync(dir, { recursive: true, force: true }); });

/** Wait for an event in the hub — by notification, without checking in a loop. */
const until = (pred: (e: ReturnType<typeof hub.events>[number]) => boolean) => new Promise<void>(res => {
  if (hub.events().some(pred)) return res();
  const off = hub.onEvent(e => { if (pred(e)) { off(); res(); } });
});

test('registry: all participants with roles and places on the map; keys do not leave the hub', async () => {
  const reg = hub.registry();
  expect(reg.world?.name).toBe('Phuket');
  expect(reg.participants.filter(p => p.role === 'shop').every(p => p.places?.length)).toBe(true);
  expect(reg.participants.filter(p => p.role === 'carrier').every(p => p.zone)).toBe(true);
  expect(reg.participants.filter(p => p.secret).length).toBeGreaterThan(20);
  const pub = await (await fetch(hub.url + '/registry', { headers: { authorization: `Bearer ${hub.token}` } })).json() as { participants: { secret?: string }[] };
  expect(pub.participants.some(p => p.secret)).toBe(false);
  // a page of another site on the same machine: without the token nothing, with it — not from a foreign origin, and it cannot pose as a source
  const get = (path: string, headers = {}) => fetch(hub.url + path, { headers }).then(r => r.status);
  expect(await get('/events')).toBe(403);
  expect(await get('/live')).toBe(403);
  expect(await get(`/events?token=${hub.token}`, { origin: 'https://example.org' })).toBe(403);
  expect(await get('/tap', { origin: 'http://localhost:3000' })).toBe(403);
  expect(() => startHub({ port: 0, hostname: '0.0.0.0' })).toThrow(/this machine/);
}, 30_000);   // right after the start the world is still busy with proofs

test('all steps of a deal are visible: quotes, offer, network events, journal records', async () => {
  await until(e => e.envelope?.type === 'chain.deal' && JSON.stringify(e.envelope.body).includes(deal));
  const types = new Set(hub.events().filter(e => !e.ref).map(e => e.envelope?.type ?? `record:${e.record!.type}`));
  for (const t of ['verifier.apply', 'accreditor.apply', 'node.quote.request', 'node.quote', 'agreement.propose', 'chain.deal', 'chain.balance', 'indexer.search', 'accord.log.push', 'record:commerce.listing', 'record:accord.accreditation'])
    expect(types.has(t)).toBe(true);
});

test('who sees what: one message, at the sender and at the recipient; the second copy is a reference', () => {
  const sent = hub.events().filter(e => e.envelope?.type === 'agreement.propose');
  for (const first of sent) {
    const both = hub.events().filter(e => e.envelope?.id === first.envelope!.id || e.ref === first.envelope!.id);
    expect(new Set(both.map(e => e.seen_by)).size).toBe(2);              // the buyer sent it, the other party received it
    expect(both.filter(e => e.envelope).length).toBe(1);                  // the envelope itself — once
    expect(both.some(e => e.dir === 'out' && e.seen_by === first.envelope!.from)).toBe(true);
  }
});

test('"god mode": the address in the offer is sealed for the courier — the hub opens it with the courier\'s key', async () => {
  const p = hub.events().find(e => e.envelope?.type === 'agreement.propose')!;
  expect(JSON.stringify(p.envelope!.body)).not.toContain(w.buyers[0]!.spec.address.street);
  const r = (await hub.reveal(p.seq)).find(x => x.path === 'offer.terms.address')!;
  expect(r).toBeDefined();
  expect((r.value as { street: string }).street).toBe(w.buyers[0]!.spec.address.street);
  const carrier = w.carriers.find(c => c.did === r.opened_by)!;
  expect(carrier).toBeDefined();
}, 30_000);

test('screen over WebSocket: a snapshot, then new events immediately', async () => {
  const ws = new WebSocket(hub.liveUrl);
  const first = await new Promise<ViewerMessage>(res => { ws.onmessage = m => res(JSON.parse(String(m.data))); });
  expect(first.type).toBe('snapshot');
  const next = new Promise<ViewerMessage>(res => { ws.onmessage = m => res(JSON.parse(String(m.data))); });
  await w.shops[0]!.node.note('demo.ping', { hello: 'observer' });
  const ev = await next;
  expect(ev.type === 'event' && ev.event.record?.type).toBe('demo.ping');
  ws.close();
});

test('screen model: an order with goods and state, no duplicates, a participant\'s point of view', async () => {
  await until(e => e.envelope?.type === 'chain.deal' && JSON.stringify(e.envelope.body).includes(deal));
  const s = new WorldStore();
  const asked: string[] = [];
  s.onSealed = key => { asked.push(key) };
  s.setRegistry(hub.registry());
  for (const e of hub.events()) s.ingest(e as never);
  expect(new Set(s.msgList.map(m => m.key)).size).toBe(s.msgList.length);
  const o = s.order(deal)!;
  expect(o.escrow?.state).toBe('locked');
  // the goods are sealed for the buyer and the shop: they are not in the open, "god mode" opens them with a party's key
  expect(o.items.length).toBe(0);
  expect(asked).toContain(o.key);
  const goods = (await hub.reveal(o.msgs.find(m => m.env.type === 'agreement.propose')!.seq)).find(x => x.path === 'offer.terms.goods');
  expect(((goods?.value as { items?: { title?: string }[] } | undefined)?.items?.[0]?.title)).toBeTruthy();
  // the screen itself asks to open sealed content and adds the goods and prices to the order
  s.unsealOrder(deal, await hub.reveal(o.msgs.find(m => m.env.type === 'agreement.propose')!.seq));
  expect(o.items[0]?.title).toBeTruthy();
  expect(o.goods).toBeGreaterThan(0);
  expect(o.total).toBeGreaterThanOrEqual(o.goods);
  expect(o.trail?.steps.some(x => x.kind === 'search')).toBe(true);           // how the buyer searched and chose
  expect(Object.keys(o.roles)).toEqual(expect.arrayContaining(['buyer', 'seller', 'carrier']));
  expect(s.balances.size).toBeGreaterThanOrEqual(w.shops.length + w.carriers.length + w.buyers.length);   // everyone sees their own account
  // the money is in accounts at the world's bank: the account balance arrives at the moment of change; the buyer paid from the account
  expect(s.bank.size).toBeGreaterThanOrEqual(w.shops.length + w.carriers.length + w.buyers.length);
  expect(s.bank.get(o.roles.buyer!)![w.spec.currency]!).toBeLessThan(w.buyers.find(b => b.agent.did === o.roles.buyer)!.spec.funds);
  expect(s.records.length).toBeGreaterThan(100);
  // the courier's point of view: its copies of messages; it does not see the buyer's searches
  const carrierDid = o.roles.carrier!;
  const mine = s.msgList.filter(m => m.seenBy.includes(carrierDid));
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.every(m => m.env.from === carrierDid || m.env.to === carrierDid)).toBe(true);
  expect(mine.some(m => m.env.type === 'indexer.search')).toBe(false);
  // the courier received the offer — its copy can be used to open the address with its key
  expect(o.offerSeq[carrierDid]).toBeGreaterThan(0);
  // labels are in English for all types
  for (const m of s.msgList) expect(label(m.env)).not.toMatch(/\p{Script=Cyrillic}/iu);
});

test('a recording is replayed in another hub', async () => {
  const n = hub.events().length;
  const h2 = startHub({ port: 0 });
  await h2.replay(record, 1_000_000);
  expect(h2.events().length).toBeGreaterThanOrEqual(n);
  expect(h2.registry().participants.length).toBe(hub.registry().participants.length);
  expect(h2.registry().participants.some(p => p.secret)).toBe(false);      // there are no keys in the recording
  h2.stop();
});
