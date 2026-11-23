import { expect, test } from 'bun:test';
import { validateBySchema, type SchemaBody } from 'aox-core';
import { generateWorld } from '../src/spec.ts';

const today = new Date('2026-11-23T00:00:00Z');
const goods = (await Bun.file(new URL('../../aox-indexer/examples/goods-indexer/schema.json', import.meta.url)).json()) as SchemaBody;
const food = (await Bun.file(new URL('../../aox-indexer/examples/food-indexer/schema.json', import.meta.url)).json()) as SchemaBody;

test('один seed — один и тот же мир; другой seed — другой', () => {
  expect(JSON.stringify(generateWorld({ seed: 7, today }))).toBe(JSON.stringify(generateWorld({ seed: 7, today })));
  expect(JSON.stringify(generateWorld({ seed: 8, today }))).not.toBe(JSON.stringify(generateWorld({ seed: 7, today })));
});

test('8 магазинов разных видов, 4 перевозчика, 10 покупателей; десятки позиций', () => {
  const w = generateWorld({ seed: 42, today });
  expect(w.shops.map(s => s.kind)).toEqual(['grocery', 'farm', 'apparel', 'shoes', 'electronics', 'appliances', 'furniture', 'hardware']);
  expect(w.carriers.map(c => c.card.code)).toEqual(['walk', 'cold', 'parcel', 'freight']);
  expect(w.buyers.length).toBe(10);
  const n = w.shops.reduce((s, x) => s + x.listings.length, 0), v = w.shops.reduce((s, x) => s + x.listings.reduce((a, l) => a + l.variants.length, 0), 0);
  expect(n).toBeGreaterThan(90);
  expect(v).toBeGreaterThan(250);
});

test('каждая позиция проходит схему goods, продуктовые — ещё и строгую food', () => {
  const w = generateWorld({ seed: 42, today });
  for (const s of w.shops) {
    for (const l of s.listings) {
      expect({ code: l.product_code, errors: validateBySchema(goods, 'commerce.listing', l) }).toEqual({ code: l.product_code, errors: [] });
      if (s.schemas.includes('food')) expect({ code: l.product_code, errors: validateBySchema(food, 'commerce.listing', l) }).toEqual({ code: l.product_code, errors: [] });
    }
    for (const loc of s.locations) expect(validateBySchema(goods, 'commerce.location', loc)).toEqual([]);
    expect(validateBySchema(goods, 'commerce.shop', s.shop)).toEqual([]);
  }
  for (const c of w.carriers) expect(validateBySchema(goods, 'commerce.carrier', c.card)).toEqual([]);
});

test('Сингапур: английские названия, доллары SGD, настоящие районы и индексы', () => {
  const w = generateWorld({ seed: 42, today });
  expect(w.currency).toBe('SGD');
  const text = JSON.stringify(w.shops.map(s => [s.shop, s.listings.map(l => [l.title, l.specs, l.variants.map(v => v.attributes)])]));
  expect(text).not.toMatch(/[а-яё]/i);
  for (const s of w.shops) for (const l of s.listings) for (const v of l.variants) expect(v.price.currency).toBe('SGD');
  for (const b of w.buyers) { expect(b.address.postal_code).toMatch(/^\d{6}$/); expect(Math.abs(b.zone.lat_e6 - 1_352_100)).toBeLessThan(150_000); }
  expect(w.shops[0]!.organization_claims.legal_name).toMatch(/Pte\. Ltd\.$/);
});

test('реалистичность: холодное — холодильником, крупное — грузовой, хрупкое помечено', () => {
  const w = generateWorld({ seed: 42, today });
  const all = w.shops.flatMap(s => s.listings);
  const fridge = all.find(l => l.title.includes('Refrigerator'))!;
  expect(fridge.variants[0]!.package.length_mm).toBeGreaterThan(1200);        // только грузовая
  expect(all.find(l => l.title.includes('Dumplings'))?.variants[0]!.package.storage ?? 'frozen').toBe('frozen');
  expect(all.filter(l => l.category === 'electronics.laptops').every(l => l.variants.every(v => v.package.fragile))).toBe(true);
  const jacket = all.find(l => l.category === 'apparel.outerwear');
  if (jacket) expect(new Set(jacket.variants.map(v => v.attributes.size)).size).toBeGreaterThan(2);
});
