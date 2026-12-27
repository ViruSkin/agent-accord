// Хаб наблюдателя на живом мире симуляции: всё, что участники отправляют и записывают, приходит в хаб.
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

/** Дождаться события в хабе — по уведомлению, без проверок по кругу. */
const until = (pred: (e: ReturnType<typeof hub.events>[number]) => boolean) => new Promise<void>(res => {
  if (hub.events().some(pred)) return res();
  const off = hub.onEvent(e => { if (pred(e)) { off(); res(); } });
});

test('реестр: все участники с ролями, местами на карте; ключи наружу не уходят', async () => {
  const reg = hub.registry();
  expect(reg.world?.name).toBe('Phuket');
  expect(reg.participants.filter(p => p.role === 'shop').every(p => p.places?.length)).toBe(true);
  expect(reg.participants.filter(p => p.role === 'carrier').every(p => p.zone)).toBe(true);
  expect(reg.participants.filter(p => p.secret).length).toBeGreaterThan(20);
  const pub = await (await fetch(hub.url + '/registry')).json() as { participants: { secret?: string }[] };
  expect(pub.participants.some(p => p.secret)).toBe(false);
});

test('видны все ступени сделки: котировки, предложение, события сети, записи журналов', async () => {
  await until(e => e.envelope?.type === 'chain.deal' && JSON.stringify(e.envelope.body).includes(deal));
  const types = new Set(hub.events().filter(e => !e.ref).map(e => e.envelope?.type ?? `record:${e.record!.type}`));
  for (const t of ['verifier.apply', 'accreditor.apply', 'node.quote.request', 'node.quote', 'agreement.propose', 'chain.deal', 'chain.balance', 'indexer.search', 'accord.log.push', 'record:commerce.listing', 'record:accord.accreditation'])
    expect(types.has(t)).toBe(true);
});

test('кто как видит: одно сообщение — у отправителя и у получателя; вторая копия — ссылкой', () => {
  const sent = hub.events().filter(e => e.envelope?.type === 'agreement.propose');
  for (const first of sent) {
    const both = hub.events().filter(e => e.envelope?.id === first.envelope!.id || e.ref === first.envelope!.id);
    expect(new Set(both.map(e => e.seen_by)).size).toBe(2);              // покупатель отправил, сторона получила
    expect(both.filter(e => e.envelope).length).toBe(1);                  // сам конверт — один раз
    expect(both.some(e => e.dir === 'out' && e.seen_by === first.envelope!.from)).toBe(true);
  }
});

test('режим «бога»: адрес в предложении запечатан для курьера — хаб открывает его ключом курьера', async () => {
  const p = hub.events().find(e => e.envelope?.type === 'agreement.propose')!;
  expect(JSON.stringify(p.envelope!.body)).not.toContain(w.buyers[0]!.spec.address.street);
  const r = (await hub.reveal(p.seq)).find(x => x.path === 'offer.terms.address')!;
  expect(r).toBeDefined();
  expect((r.value as { street: string }).street).toBe(w.buyers[0]!.spec.address.street);
  const carrier = w.carriers.find(c => c.did === r.opened_by)!;
  expect(carrier).toBeDefined();
}, 30_000);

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

test('модель экрана: заказ с товаром и состоянием, без дублей, точка зрения участника', async () => {
  await until(e => e.envelope?.type === 'chain.deal' && JSON.stringify(e.envelope.body).includes(deal));
  const s = new WorldStore();
  const asked: string[] = [];
  s.onSealed = key => { asked.push(key) };
  s.setRegistry(hub.registry());
  for (const e of hub.events()) s.ingest(e as never);
  expect(new Set(s.msgList.map(m => m.key)).size).toBe(s.msgList.length);
  const o = s.order(deal)!;
  expect(o.escrow?.state).toBe('locked');
  // товар запечатан для покупателя и магазина: открыто его нет, режим «бога» открывает его ключом стороны
  expect(o.items.length).toBe(0);
  expect(asked).toContain(o.key);
  const goods = (await hub.reveal(o.msgs.find(m => m.env.type === 'agreement.propose')!.seq)).find(x => x.path === 'offer.terms.goods');
  expect(((goods?.value as { items?: { title?: string }[] } | undefined)?.items?.[0]?.title)).toBeTruthy();
  // экран сам просит открыть запечатанное и дописывает товар и цены в заказ
  s.unsealOrder(deal, await hub.reveal(o.msgs.find(m => m.env.type === 'agreement.propose')!.seq));
  expect(o.items[0]?.title).toBeTruthy();
  expect(o.goods).toBeGreaterThan(0);
  expect(o.total).toBeGreaterThanOrEqual(o.goods);
  expect(o.trail?.steps.some(x => x.kind === 'search')).toBe(true);           // как покупатель искал и выбирал
  expect(Object.keys(o.roles)).toEqual(expect.arrayContaining(['buyer', 'seller', 'carrier']));
  expect(s.balances.size).toBeGreaterThanOrEqual(w.shops.length + w.carriers.length + w.buyers.length);   // все видят свой счёт
  // деньги — на счетах в банке мира: остаток счёта приходит в момент изменения; покупатель заплатил со счёта
  expect(s.bank.size).toBeGreaterThanOrEqual(w.shops.length + w.carriers.length + w.buyers.length);
  expect(s.bank.get(o.roles.buyer!)![w.spec.currency]!).toBeLessThan(w.buyers.find(b => b.agent.did === o.roles.buyer)!.spec.funds);
  expect(s.records.length).toBeGreaterThan(100);
  // точка зрения курьера: его копии сообщений; поиски покупателя ему не видны
  const carrierDid = o.roles.carrier!;
  const mine = s.msgList.filter(m => m.seenBy.includes(carrierDid));
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.every(m => m.env.from === carrierDid || m.env.to === carrierDid)).toBe(true);
  expect(mine.some(m => m.env.type === 'indexer.search')).toBe(false);
  // курьер получил предложение — по его копии можно открыть адрес его ключом
  expect(o.offerSeq[carrierDid]).toBeGreaterThan(0);
  // подписи на английском для всех типов
  for (const m of s.msgList) expect(label(m.env)).not.toMatch(/[а-яё]/i);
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
