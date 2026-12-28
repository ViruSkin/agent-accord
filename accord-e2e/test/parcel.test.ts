// Schema v0.3: packaging of variants, attributes by category, delivery by parcel.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// zero-knowledge proofs take seconds to build: all scenarios get a margin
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

/** Quote for buying the first item found. */
async function pq(name: string, quantity: number) {
  const { hits } = await w.agent.searchEverywhere({ ...q(name), group: 'variant' });
  const hit = hits.find(h => h.variants.length === 1)!;
  return quotePurchase(w.agent, { hit, variant: hit.variants[0]!, quantity, zone: order.zone, schema: 'goods', arbiters: w.buyerArbiters });
}
type Parcel = { weight_g: number; volume_cm3: number; max_side_mm: number; fragile: boolean; storage: string };
const parcelOf = (x: Quote) => (x.terms as { parcel: Parcel }).parcel;

describe('parcel', () => {
  test('the shop calculates the parcel in the quote: weight, volume, longest side, fragility', async () => {
    const paint = await pq('paint', 2);
    expect(parcelOf(paint.seller.quote)).toMatchObject({ weight_g: 6600, max_side_mm: 190, fragile: false, storage: 'ambient' });
    expect(parcelOf(paint.seller.quote).volume_cm3).toBe(2 * 160 * 160 * 190 / 1000);
    const lamps = await pq('lamp', 3);
    expect(parcelOf(lamps.seller.quote)).toMatchObject({ weight_g: 180, fragile: true });
  });

  test('the carrier takes the same parcel, the price grows with the weight', async () => {
    const light = await pq('paint', 1), heavy = await pq('paint', 4);
    expect(parcelOf(light.carrier!.quote)).toEqual(parcelOf(light.seller.quote));
    // price = pickup 190 ₽ + 25 ₽ per km + 10 ₽ for each started kg (3.3 kg → 4, 13.2 kg → 14)
    const check = (x: Awaited<ReturnType<typeof pq>>, kg: number) => {
      const t = x.carrier!.quote.terms as { distance_m: number };
      expect(x.carrier!.price.amount).toBe(19000 + 2500 * Math.ceil(t.distance_m / 1000) + 1000 * kg);
    };
    check(light, 4); check(heavy, 14);
  });

  test('a parcel heavier than the carrier takes: search does not find it, and a direct request is refused with a reason', async () => {
    const big = { weight_g: 40_000, volume_cm3: 90_000, max_side_mm: 600, fragile: false, storage: 'ambient', max_hours: null };
    const near = { ...order.zone, radius_m: 50_000 };
    const found = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.carrier', near, filters: [{ path: 'max_weight_g', op: 'range', min: big.weight_g }] });
    expect(found.hits).toEqual([]);
    await expect(w.agent.deals.requestQuote(w.carrier.node.did, w.carrier.url, { from: order.zone, to: order.zone, parcel: big })).rejects.toThrow(/heavier than 30 kg/);
    await expect(w.agent.deals.requestQuote(w.carrier.node.did, w.carrier.url, { from: order.zone, to: order.zone, parcel: { ...big, weight_g: 1000, storage: 'frozen' } })).rejects.toThrow(/no storage mode frozen/);
  });

  test('the parcel cannot be swapped: with a carrier quote for a light parcel the shop refuses', async () => {
    const real = await pq('paint', 4);
    const light = await pq('paint', 1);
    // the parcel in the carrier's quote is from another (light) purchase, cheaper
    const forged = { ...real, carrier: light.carrier };
    const r = await executePurchase(w.agent, forged, { address: order.address, zone: order.zone, chain: w.chain, fund: false });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain('another parcel');
  });

  test('an ordinary purchase with the new schema goes through to the end', async () => {
    const r = await buy(w.agent, { query: q('hose'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters });
    expect(r.ok).toBe(true);
    await w.agent.party!.idle();                                       // network events have been processed
    expect(w.agent.party!.deal(r.agreementId as HashId)!.lines.length).toBeGreaterThanOrEqual(2);   // lines for the shop and delivery in the network
  });
});

describe('attributes by category', () => {
  test('an attribute outside the allowed values — the shop cannot publish; a described one is published and searchable', async () => {
    const ix = w.indexers[0]!;
    const base = { product_code: 'lamp-test', title: 'Test bulb', category: 'lighting.bulbs', sale_unit: 'piece', specs: { socket: 'e27', power_w: 7 },
      variants: [{ sku: 'lt-1', attributes: { color_temp_k: 3000 }, price: { amount: 10000, currency: 'RUB' }, package: { weight_g: 50, length_mm: 60, width_mm: 60, height_mm: 100, fragile: true }, stock: [{ location: 'wh-1', quantity: 5 }] }] };
    await expect(w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', { ...base, specs: { socket: 'e40' } } as never)).rejects.toThrow(/socket: one of/);
    await expect(w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', { ...base, variants: [{ ...base.variants[0], attributes: { color_temp_k: 50 } }] } as never)).rejects.toThrow(/color_temp_k: at least 1500 K/);
    await expect(w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', { ...base, variants: [(({ package: _p, ...v }) => v)(base.variants[0]!)] } as never)).rejects.toThrow(/package: required/);
    const indexed = new Promise<void>(res => { const off = w.shop.node.onReceipt(() => { off(); res(); }); });
    await w.shop.node.publish(ix.ix.did, 'goods', 'commerce.listing', base as never);
    await indexed;
    const { hits } = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.listing', filters: [{ path: 'specs.power_w', op: 'range', max: 8 }, { path: 'variants.attributes.color_temp_k', op: 'range', min: 2900, max: 3100 }] });
    expect(hits.map(h => (h.record.body as { product_code: string }).product_code)).toContain('lamp-test');
  });
});
