// Хаб наблюдателя на живом мире симуляции: всё, что участники отправляют и записывают, приходит в хаб.
import { expect, test, beforeAll, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import type { HashId } from 'aox-core';
import { startHub } from '../src/hub.ts';
import type { ViewerMessage } from '../src/types.ts';
import { generateWorld } from '../../aox-sim/src/spec.ts';
import { startSimWorld, type SimWorld } from '../../aox-sim/src/world.ts';
import { buy } from '../../aox-agent/examples/commerce/buy.ts';
import { messages, deals, visible, balances, records } from '../web/src/lib/model.ts';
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
    zone: b.spec.zone, address: b.spec.address, ledger: { did: w.ledger.did, url: w.ledgerUrl }, arbiters: b.arbiters });
  expect(r.ok).toBe(true);
  deal = r.agreementId as HashId;
}, 120_000);
afterAll(() => { w?.stop(); hub.stop(); rmSync(dir, { recursive: true, force: true }); });

/** Дождаться события в хабе — по уведомлению, без проверок по кругу. */
const until = (pred: (e: ReturnType<typeof hub.events>[number]) => boolean) => new Promise<void>(res => {
  if (hub.events().some(pred)) return res();
  const off = hub.onEvent(e => { if (pred(e)) { off(); res(); } });
});

test('реестр: все участники с ролями, местами на карте; ключи наружу не уходят', async () => {
  const reg = hub.registry();
  expect(reg.world?.name).toBe('Singapore');
  expect(reg.participants.filter(p => p.role === 'shop').every(p => p.places?.length)).toBe(true);
  expect(reg.participants.filter(p => p.role === 'carrier').every(p => p.zone)).toBe(true);
  expect(reg.participants.filter(p => p.secret).length).toBeGreaterThan(20);
  const pub = await (await fetch(hub.url + '/registry')).json() as { participants: { secret?: string }[] };
  expect(pub.participants.some(p => p.secret)).toBe(false);
});

test('видны все ступени сделки: котировки, предложение, оплата, события леджера, записи журналов', async () => {
  await until(e => e.envelope?.type === 'ledger.update' && JSON.stringify(e.envelope.body).includes(deal));
  const types = new Set(hub.events().map(e => e.envelope?.type ?? `record:${e.record!.type}`));
  for (const t of ['verifier.apply', 'accreditor.apply', 'node.quote.request', 'node.quote', 'agreement.propose', 'ledger.escrow.open', 'ledger.update', 'indexer.search', 'aox.log.push', 'record:commerce.listing', 'record:aox.accreditation'])
    expect(types.has(t)).toBe(true);
});

test('кто как видит: одно сообщение — у отправителя и у получателя', () => {
  const sent = hub.events().filter(e => e.envelope?.type === 'agreement.propose');
  const ids = new Set(sent.map(e => e.envelope!.id));
  for (const id of ids) {
    const both = sent.filter(e => e.envelope!.id === id);
    expect(new Set(both.map(e => e.seen_by)).size).toBe(2);              // покупатель отправил, сторона получила
    expect(both.some(e => e.dir === 'out' && e.seen_by === both[0]!.envelope!.from)).toBe(true);
  }
});

test('режим «бога»: адрес в предложении запечатан для курьера — хаб открывает его ключом курьера', async () => {
  const p = hub.events().find(e => e.envelope?.type === 'agreement.propose')!;
  expect(JSON.stringify(p.envelope!.body)).not.toContain(w.buyers[0]!.spec.address.street);
  const r = await hub.reveal(p.seq);
  expect(r.length).toBe(1);
  expect(r[0]!.path).toBe('offer.terms.address');
  expect((r[0]!.value as { street: string }).street).toBe(w.buyers[0]!.spec.address.street);
  const carrier = w.carriers.find(c => c.did === r[0]!.opened_by)!;
  expect(carrier).toBeDefined();
});

test('экран по WebSocket: снимок, затем новые события сразу', async () => {
  const ws = new WebSocket(hub.liveUrl);
  const first = await new Promise<ViewerMessage>(res => { ws.onmessage = m => res(JSON.parse(String(m.data))); });
  expect(first.type).toBe('snapshot');
  const next = new Promise<ViewerMessage>(res => { ws.onmessage = m => res(JSON.parse(String(m.data))); });
  await w.shops[0]!.node.note('demo.ping', { hello: 'observer' });
  const ev = await next;
  expect(ev.type === 'event' && ev.event.record?.type).toBe('demo.ping');
  ws.close();
});

test('модель экрана: сделка с товаром и состоянием, сообщения без дублей, точка зрения участника', async () => {
  await until(e => e.envelope?.type === 'ledger.update' && JSON.stringify(e.envelope.body).includes(deal));
  const ev = hub.events() as never[];
  const msgs = messages(ev);
  expect(new Set(msgs.map(m => m.key)).size).toBe(msgs.length);
  const d = deals(msgs).find(x => x.id === deal)!;
  expect(d.escrow?.state).toBe('locked');
  expect(d.title).toBeTruthy();
  expect(Object.keys(d.roles)).toEqual(expect.arrayContaining(['buyer', 'seller', 'carrier']));
  expect(balances(msgs).size).toBeGreaterThanOrEqual(w.shops.length + w.carriers.length + w.buyers.length);   // все видят свой счёт
  expect(records(ev).length).toBeGreaterThan(100);
  // точка зрения курьера: только его сообщения; поиски покупателя ему не видны
  const carrierDid = d.roles.carrier!;
  const mine = messages(visible(ev, { kind: 'participant', did: carrierDid }));
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.every(m => m.env.from === carrierDid || m.env.to === carrierDid)).toBe(true);
  expect(mine.some(m => m.env.type === 'indexer.search' && m.env.from !== carrierDid)).toBe(false);
  // подписи на английском для всех типов
  for (const m of msgs) expect(label(m.env)).not.toMatch(/[а-яё]/i);   // текст ошибок участников — внутри конверта, подпись — по коду
});

test('запись проигрывается в другом хабе', async () => {
  const n = hub.events().length;
  const h2 = startHub({ port: 0 });
  await h2.replay(record, 1_000_000);
  expect(h2.events().length).toBeGreaterThanOrEqual(n);
  expect(h2.registry().participants.length).toBe(hub.registry().participants.length);
  expect(h2.registry().participants.some(p => p.secret)).toBe(false);      // ключей в записи нет
  h2.stop();
});
