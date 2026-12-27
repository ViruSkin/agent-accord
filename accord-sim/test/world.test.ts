// Мир целиком: покупки разных категорий — каждая уезжает подходящей доставкой.
import { expect, test, beforeAll, afterAll, describe, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(60_000);
import type { HashId } from 'accord-core';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { generateWorld } from '../src/spec.ts';
import { startSimWorld, type SimWorld } from '../src/world.ts';

let w: SimWorld;
beforeAll(async () => {
  w = await startSimWorld(generateWorld({ seed: 42 }), { dir: new URL('../.test-data/world/', import.meta.url).pathname });
}, 120_000);
afterAll(() => w?.stop());

/** Купить первое подходящее: категория (и уточнения), покупатель рядом с центром. */
async function purchase(buyerIdx: number, schema: 'goods' | 'food', category: string, extra: object[] = [], quantity = 1) {
  const b = w.buyers[buyerIdx]!;
  const acc = w.bank.accounts.balance(b.agent.did, w.spec.currency)!;
  const r = await buy(b.agent, { query: { schema, type: 'commerce.listing', filters: [{ path: 'category', op: 'eq', value: category }, ...extra] as never }, quantity,
    zone: b.spec.zone, address: b.spec.address, chain: w.chain, arbiters: b.arbiters });
  expect(r.ok ? 'ok' : JSON.stringify(r).slice(0, 600)).toBe('ok');
  // деньги покупателя — на счёте в банке: оплата выпущена со счёта в момент блокировки
  expect(w.bank.accounts.balance(b.agent.did, w.spec.currency)!).toBeLessThan(acc);
  const a = b.agent.deals.agreement(r.agreementId as HashId)!;
  const carrier = w.carriers.find(c => c.did === a.offer.roles.carrier)!;
  return { r, a, carrier: carrier.spec.card.code };
}

describe('мир', () => {
  test('все участники на месте', () => {
    const roles = w.participants.map(p => p.role);
    expect(roles.filter(r => r === 'shop').length).toBe(6);
    expect(roles.filter(r => r === 'carrier').length).toBe(8);
    expect(roles.filter(r => r === 'indexer').length).toBe(2);
    expect(roles.filter(r => r === 'buyer').length).toBe(12);
    expect(roles.filter(r => r === 'issuer').length).toBe(1);                 // банк мира: счета всех участников
    expect(w.buyers.every(b => b.agent.party!.wallet.balance(w.spec.currency) === 0 && w.balance(b.agent.did) > 0)).toBe(true);
  });

  test('молоко через продуктовый индексатор — везёт только LINE MAN (холод)', async () => {
    const { carrier, a } = await purchase(0, 'food', 'food.dairy');
    expect(carrier).toBe('lineman');
    expect(a.offer.roles.insurer).toBeUndefined();             // мелочь не страхуют
  });

  test('продуктовый индексатор: «без молока и глютена»', async () => {
    const { hits } = await w.buyers[0]!.agent.searchEverywhere({ schema: 'food', type: 'commerce.listing', filters: [{ path: 'specs.allergens', op: 'none', values: ['milk', 'gluten'] }] });
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) expect((h.record.body as { specs: { allergens: string[] } }).specs.allergens).not.toContainAnyValues(['milk', 'gluten']);
  });

  test('диван — только грузовая доставка (Lalamove)', async () => {
    const { carrier, a } = await purchase(1, 'goods', 'home.furniture', [{ path: 'variants.package.weight_g', op: 'range', min: 60_000 }]);
    expect(carrier).toBe('lalamove');
    expect(a.offer.roles.insurer).toBe(w.insurer.i.did);       // дорогой груз застрахован магазином
    expect(((a.offer.quotes.find(q => q.issuer === a.offer.roles.seller)!.terms) as { parcel: { weight_g: number } }).parcel.weight_g).toBeGreaterThan(60_000);
  });

  test('холодильник — грузовая; ноутбук — хрупкая посылка', async () => {
    expect((await purchase(2, 'goods', 'electronics.appliances', [{ path: 'specs.volume_l', op: 'range', min: 100 }])).carrier).toBe('lalamove');
    const nb = await purchase(3, 'goods', 'electronics.laptops');
    expect(((nb.a.offer.quotes.find(q => q.issuer === nb.a.offer.roles.seller)!.terms) as { parcel: { fragile: boolean } }).parcel.fragile).toBe(true);
    expect(nb.carrier).not.toBe('lalamove');
  });

  test('куртка Nike размера M — по атрибутам категории', async () => {
    const { r } = await purchase(4, 'goods', 'apparel.outerwear', [{ path: 'variants.attributes.size', op: 'eq', value: 'M' }]);
    expect(String(r.summary.sku)).toContain('-M');
  });
});
