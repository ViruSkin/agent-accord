// Сквозные сценарии сферы «еда с доставкой» (ADR 0038, профиль food/v0): составной заказ из двух кухонь и курьера
// одним соглашением; атомарность подтверждением — кухни начинают готовить, только когда подтвердили все; не подтвердил
// кто-то один — деньги назад целиком и никто ничего не приготовил; после подтверждения несостоявшаяся часть — назад.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import type { Kitchen } from '../../accord-node/examples/food/kitchen-service.ts';
import type { Courier } from '../../accord-node/examples/food/courier-service.ts';
import { quoteKitchen, quoteCourier, orderFood, isCommitted, bags, signBag, lateFeeLocked, tipCourier, type CheckedKitchen } from '../../accord-agent/examples/food/order.ts';
import { startFoodWorld, CUR, type FoodWorld } from '../src/food-world.ts';

const timing = { accept_ms: 6_000, ready_ms: 18_000, deliver_ms: 30_000 };
const here = { lat_e6: 7_820_000, lon_e6: 98_300_000 };
const drop = { lat_e6: 7_821_000, lon_e6: 98_301_000, note: 'Kata, вилла 7' };
const padThai = [{ code: 'pad-thai', qty: 2 }], sushi = [{ code: 'salmon-set', qty: 1 }];
let w: FoodWorld, me: Agent, thai: Kitchen, sushiBar: Kitchen, noLicense: Kitchen, niran: Courier;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, thai.node.party!, sushiBar.node.party!, niran.node.party!].map(p => p.idle()));
const started = (k: Kitchen, id: () => HashId | undefined) => new Promise<void>(r => k.onStart(x => { if (x === id()) r(); }));
/** Дождаться, пока у покупателя есть подтверждения всех сторон (по событиям сети). */
const committedAt = (id: HashId) => isCommitted(me, id) ? Promise.resolve() : when(me.party!, e => e.escrow === id && e.kind === 'fact' && isCommitted(me, id)).then(() => undefined);
const hit = (k: Kitchen | Courier) => ({ author: k.did, url: k.node.config().public_url as string });

/** Заказ у кухонь (по позициям) и курьера. */
async function order(parts: [Kitchen, typeof padThai][]) {
  await quiet();
  const ks: CheckedKitchen[] = [];
  for (const [k, items] of parts) ks.push(await quoteKitchen(me, hit(k), items));
  const c = await quoteCourier(me, hit(niran), parts.length);
  const id = await orderFood(me, ks, c, { chain: w.chain, timing, drop });
  return { id, ks, c, total: ks.reduce((s, k) => s + k.price.total.amount, 0) + c.price.amount };
}
/** Курьер вручает пакет k: покупатель проверяет пакет и подтверждает встречу под него. */
async function handOver(id: HashId, k: number, items: typeof padThai) {
  const bag = (await bags(me, id))[k]!;
  const [door, phone] = proximityPair();
  const [r, t] = await Promise.all([niran.deliver(id, k, door), signBag(me, id, k, bag, items, phone)]);
  expect(t).not.toBeNull();
  return r;
}

beforeAll(async () => {
  w = await startFoodWorld({ dir: new URL('../.test-data/food/', import.meta.url).pathname });
  thai = await w.addKitchen('Krua Thai', { cuisine: 'thai', license: true, location: here, cook_ms: 3_000, menu: [
    { code: 'pad-thai', title: 'Pad Thai with shrimp', cuisine: 'thai', price: { amount: 120_00, currency: CUR }, veg: false },
    { code: 'som-tam', title: 'Som Tam', cuisine: 'thai', price: { amount: 80_00, currency: CUR }, veg: true }] });
  sushiBar = await w.addKitchen('Sushi Kata', { cuisine: 'japanese', license: true, location: { lat_e6: 7_822_000, lon_e6: 98_302_000 }, cook_ms: 4_000, menu: [
    { code: 'salmon-set', title: 'Salmon set 12 pcs', cuisine: 'japanese', price: { amount: 350_00, currency: CUR }, veg: false }] });
  noLicense = await w.addKitchen('Street Wok', { cuisine: 'thai', license: false, location: here, cook_ms: 2_000, menu: [
    { code: 'fried-rice', title: 'Fried rice', cuisine: 'thai', price: { amount: 60_00, currency: CUR }, veg: false }] });
  niran = await w.addCourier('Niran', { location: here, base: { amount: 40_00, currency: CUR }, per_pickup: { amount: 20_00, currency: CUR }, ride_ms: 5_000 });
  me = await w.addBuyer('buyer', 10_000_00);
}, 240_000);
afterAll(() => w?.stop());

describe('1. поиск и допуск', () => {
  test('тайская кухня рядом; кухня без санитарного допуска — агент не заказывает', async () => {
    const { hits } = await me.searchEverywhere({ schema: 'meals', type: 'meals.dish', filters: [{ path: 'cuisine', op: 'eq', value: 'thai' }], near: { ...here, radius_m: 5_000 } });
    expect(hits.map((h: Hit) => (h.record.body as { code: string }).code).sort()).toEqual(['fried-rice', 'pad-thai', 'som-tam']);
    await expect(quoteKitchen(me, hit(noLicense), [{ code: 'fried-rice', qty: 1 }])).rejects.toThrow('санитарного допуска');
  });
});

describe('2. составной заказ', () => {
  test('две кухни и курьер: готовить начали только после подтверждения всех, оба пакета вручены — все получили своё', async () => {
    await quiet();
    let id: HashId | undefined;
    const b0 = bal(me.party!), t0 = bal(thai.node.party!), s0 = bal(sushiBar.node.party!), c0 = bal(niran.node.party!);
    const st = Promise.all([started(thai, () => id), started(sushiBar, () => id)]);
    const o = await order([[thai, padThai], [sushiBar, sushi]]);
    id = o.id;
    await st;
    await committedAt(id);
    expect(isCommitted(me, id)).toBe(true);
    thai.ready(id); sushiBar.ready(id);
    expect((await niran.pickUp(id, 0)).ok).toBe(true);
    expect((await niran.pickUp(id, 1)).ok).toBe(true);
    const c = closed(me.party!, id);
    expect((await handOver(id, 0, padThai)).ok).toBe(true);
    expect((await handOver(id, 1, sushi)).ok).toBe(true);
    await c;
    await balanceIs(thai.node.party!, t0 + 240_00);
    await balanceIs(sushiBar.node.party!, s0 + 350_00);
    await balanceIs(niran.node.party!, c0 + 80_00);
    await balanceIs(me.party!, b0 - o.total);
  });

  test('одна кухня закрыта — заказ не состоялся целиком: вторая не готовила, деньги назад', async () => {
    await quiet();
    const b0 = bal(me.party!);
    sushiBar.open = false;
    try {
      const { id } = await order([[thai, padThai], [sushiBar, sushi]]);
      await closed(me.party!, id);
      expect(isCommitted(me, id)).toBe(false);
      expect(thai.cooking(id)).toBe(false);
      expect(() => thai.ready(id)).toThrow('не подтверждён');
      await balanceIs(me.party!, b0);
    } finally { sushiBar.open = true; }
  });

  test('курьер не на линии — кухни не начинали, деньги назад', async () => {
    await quiet();
    const b0 = bal(me.party!);
    niran.online = false;
    try {
      const { id } = await order([[thai, padThai]]);
      await closed(me.party!, id);
      expect(thai.cooking(id)).toBe(false);
      await balanceIs(me.party!, b0);
    } finally { niran.online = true; }
  });
});

describe('3. после подтверждения', () => {
  test('вторая кухня не отдала пакет к сроку — её часть назад, первая и курьер получили своё', async () => {
    await quiet();
    let id: HashId | undefined;
    const b0 = bal(me.party!), t0 = bal(thai.node.party!), s0 = bal(sushiBar.node.party!), c0 = bal(niran.node.party!);
    const st = started(thai, () => id);
    const o = await order([[thai, padThai], [sushiBar, sushi]]);
    id = o.id;
    await st;
    thai.ready(id);                         // суши так и не приготовили
    expect((await niran.pickUp(id, 0)).ok).toBe(true);
    await expect(niran.pickUp(id, 1)).rejects.toThrow('ещё не готово');
    const c = closed(me.party!, id);
    expect((await handOver(id, 0, padThai)).ok).toBe(true);
    await c;
    await balanceIs(thai.node.party!, t0 + 240_00);
    await balanceIs(sushiBar.node.party!, s0);
    await balanceIs(niran.node.party!, c0 + 80_00);
    await balanceIs(me.party!, b0 - 240_00 - 80_00);
  });
});

describe('4. скидка за опоздание и чаевые', () => {
  let fast: Courier;
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  const promised = { ...timing, promise_ms: 23_000 };
  beforeAll(async () => {
    fast = await w.addCourier('Kata Express', { location: here, base: { amount: 50_00, currency: CUR }, per_pickup: { amount: 20_00, currency: CUR }, ride_ms: 5_000, late_fee: { amount: 30_00, currency: CUR } });
  });
  /** Заказ у тайской кухни с обещанным сроком; курьер внёс залог скидки и подтвердил; пакет забран. */
  async function promisedOrder() {
    await quiet(); await fast.node.party!.idle();
    const k = await quoteKitchen(me, hit(thai), padThai);
    const c = await quoteCourier(me, hit(fast), 1);
    expect(c.late_fee?.amount).toBe(30_00);
    const id = await orderFood(me, [k], c, { chain: w.chain, timing: promised, drop });
    await committedAt(id);
    expect(lateFeeLocked(me, id, c)).toBe(true);                       // залог курьера внесён до его подтверждения
    thai.ready(id);
    expect((await fast.pickUp(id, 0)).ok).toBe(true);
    return { id, price: k.price.total.amount + c.price.amount, courier: c.price.amount };
  }
  async function give(id: HashId) {
    const bag = (await bags(me, id))[0]!;
    const [door, phone] = proximityPair();
    const [r, t] = await Promise.all([fast.deliver(id, 0, door), signBag(me, id, 0, bag, padThai, phone)]);
    expect(t).not.toBeNull();
    expect(r.ok).toBe(true);
  }

  test('курьер не довёз к обещанному сроку — покупателю скидка из залога курьера, еду всё равно довезли', async () => {
    const b0 = bal(me.party!), c0 = bal(fast.node.party!);
    const { id, price, courier } = await promisedOrder();
    const late = when(me.party!, e => e.escrow === id && e.kind === 'released' && (e.change as { index?: number }).index === 2);
    await late;                                                          // срок обещания — разовый триггер сети
    const c = closed(me.party!, id);
    await give(id);
    await c;
    await balanceIs(me.party!, b0 - price + 30_00);
    await balanceIs(fast.node.party!, c0 + courier - 30_00);
  });

  test('вовремя — залог вернулся курьеру; покупатель оставил чаевые, курьер знает, за какой заказ', async () => {
    const b0 = bal(me.party!), c0 = bal(fast.node.party!);
    const { id, price, courier } = await promisedOrder();
    const c = closed(me.party!, id);
    await give(id);
    await c;
    await tipCourier(me, id, { amount: 25_00, currency: CUR });
    expect(fast.tips(id)).toEqual([{ amount: 25_00, currency: CUR }]);
    await balanceIs(me.party!, b0 - price - 25_00);
    await balanceIs(fast.node.party!, c0 + courier + 25_00);
    void sleep;
  });

  test('курьер без скидки за опоздание — агент не обещает срок от его имени', async () => {
    const k = await quoteKitchen(me, hit(thai), padThai);
    const c = await quoteCourier(me, hit(niran), 1);
    await expect(orderFood(me, [k], c, { chain: w.chain, timing: promised, drop })).rejects.toThrow('скидки');
  });
});
