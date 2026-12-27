// Схема v0.3: упаковка у вариантов, атрибуты по категориям, доставка по посылке.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// доказательства с нулевым разглашением строятся секундами: всем сценариям — с запасом
setDefaultTimeout(120_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HashId, Quote } from '../../accord-core/src/index.ts';
import { buy, quotePurchase, executePurchase } from '../../accord-agent/examples/commerce/buy.ts';
import type { QueryTemplate } from '../../accord-agent/src/index.ts';
import { startWorld, REPO, type World } from '../src/world.ts';

const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
type F = NonNullable<QueryTemplate['filters']>;
const QS: Record<string, F> = {
  paint: [{ path: 'category', op: 'eq', value: 'paint.interior' }, { path: 'variants.attributes.volume', op: 'range', min: 2000 }],
  lamp: [{ path: 'category', op: 'eq', value: 'lighting.bulbs' }, { path: 'variants.attributes.color_temp_k', op: 'eq', value: 2700 }],
  hose: [{ path: 'category', op: 'eq', value: 'garden.hoses' }, { path: 'variants.attributes.length', op: 'eq', value: 15 }],
};
const q = (name: string): QueryTemplate => ({ schema: 'goods', type: 'commerce.listing', filters: QS[name]! });
let w: World;

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/parcel/', import.meta.url).pathname, buyerFunds: 5_000_000 });
}, 120_000);
afterAll(() => w?.stop());

/** Котировка покупки по первой найденной позиции. */
async function pq(name: string, quantity: number) {
  const { hits } = await w.agent.searchEverywhere({ ...q(name), group: 'variant' });
  const hit = hits.find(h => h.variants.length === 1)!;
  return quotePurchase(w.agent, { hit, variant: hit.variants[0]!, quantity, zone: order.zone, schema: 'goods', arbiters: w.buyerArbiters });
}
type Parcel = { weight_g: number; volume_cm3: number; max_side_mm: number; fragile: boolean; storage: string };
const parcelOf = (x: Quote) => (x.terms as { parcel: Parcel }).parcel;

describe('посылка', () => {
  test('магазин считает посылку в котировке: вес, объём, наибольшая сторона, хрупкость', async () => {
    const paint = await pq('paint', 2);
    expect(parcelOf(paint.seller.quote)).toMatchObject({ weight_g: 6600, max_side_mm: 190, fragile: false, storage: 'ambient' });
    expect(parcelOf(paint.seller.quote).volume_cm3).toBe(2 * 160 * 160 * 190 / 1000);
    const lamps = await pq('lamp', 3);
    expect(parcelOf(lamps.seller.quote)).toMatchObject({ weight_g: 180, fragile: true });
  });

  test('перевозчик берёт ту же посылку, цена растёт с весом', async () => {
    const light = await pq('paint', 1), heavy = await pq('paint', 4);
    expect(parcelOf(light.carrier!.quote)).toEqual(parcelOf(light.seller.quote));
    // цена = подача 190 ₽ + 25 ₽ за км + 10 ₽ за каждый начатый кг (3,3 кг → 4, 13,2 кг → 14)
    const check = (x: Awaited<ReturnType<typeof pq>>, kg: number) => {
      const t = x.carrier!.quote.terms as { distance_m: number };
      expect(x.carrier!.price.amount).toBe(19000 + 2500 * Math.ceil(t.distance_m / 1000) + 1000 * kg);
    };
    check(light, 4); check(heavy, 14);
  });

  test('посылка тяжелее, чем берёт перевозчик: поиск его не находит, а прямой запрос — отказ с причиной', async () => {
    const big = { weight_g: 40_000, volume_cm3: 90_000, max_side_mm: 600, fragile: false, storage: 'ambient', max_hours: null };
    const near = { ...order.zone, radius_m: 50_000 };
    const found = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.carrier', near, filters: [{ path: 'max_weight_g', op: 'range', min: big.weight_g }] });
    expect(found.hits).toEqual([]);
    await expect(w.agent.deals.requestQuote(w.carrier.node.did, w.carrier.url, { from: order.zone, to: order.zone, parcel: big })).rejects.toThrow(/тяжелее 30 кг/);
    await expect(w.agent.deals.requestQuote(w.carrier.node.did, w.carrier.url, { from: order.zone, to: order.zone, parcel: { ...big, weight_g: 1000, storage: 'frozen' } })).rejects.toThrow(/нет режима frozen/);
  });

  test('подменить посылку нельзя: котировка перевозчика на лёгкую посылку — магазин отказывается', async () => {
    const real = await pq('paint', 4);
    const light = await pq('paint', 1);
    // посылка в котировке перевозчика — от другой (лёгкой) покупки, дешевле
    const forged = { ...real, carrier: light.carrier };
    const r = await executePurchase(w.agent, forged, { address: order.address, zone: order.zone, chain: w.chain, fund: false });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain('другую посылку');
  });

  test('обычная покупка с новой схемой проходит до конца', async () => {
    const r = await buy(w.agent, { query: q('hose'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters });
    expect(r.ok).toBe(true);
    await w.agent.party!.idle();                                       // события сети разобраны
    expect(w.agent.party!.deal(r.agreementId as HashId)!.lines.length).toBeGreaterThanOrEqual(2);   // строки магазину и доставке в сети
  });
});

describe('атрибуты по категориям', () => {
  test('атрибут вне допустимого — магазин не может опубликовать; описанное — публикуется и ищется', async () => {
    const ix = w.indexers[0]!;
    const base = { product_code: 'lamp-test', title: 'Лампа проверочная', category: 'lighting.bulbs', sale_unit: 'piece', specs: { socket: 'e27', power_w: 7 },
      variants: [{ sku: 'lt-1', attributes: { color_temp_k: 3000 }, price: { amount: 10000, currency: 'RUB' }, package: { weight_g: 50, length_mm: 60, width_mm: 60, height_mm: 100, fragile: true }, stock: [{ location: 'wh-1', quantity: 5 }] }] };
    await expect(w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', { ...base, specs: { socket: 'e40' } } as never)).rejects.toThrow(/socket: одно из/);
    await expect(w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', { ...base, variants: [{ ...base.variants[0], attributes: { color_temp_k: 50 } }] } as never)).rejects.toThrow(/color_temp_k: не меньше 1500 К/);
    await expect(w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', { ...base, variants: [(({ package: _p, ...v }) => v)(base.variants[0]!)] } as never)).rejects.toThrow(/package: обязательное/);
    const indexed = new Promise<void>(res => { const off = w.shop.node.onReceipt(() => { off(); res(); }); });
    await w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', base as never);
    await indexed;
    const { hits } = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.listing', filters: [{ path: 'specs.power_w', op: 'range', max: 8 }, { path: 'variants.attributes.color_temp_k', op: 'range', min: 2900, max: 3100 }] });
    expect(hits.map(h => (h.record.body as { product_code: string }).product_code)).toContain('lamp-test');
  });
});
