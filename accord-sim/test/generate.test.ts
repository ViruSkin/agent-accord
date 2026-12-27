import { expect, test } from 'bun:test';
import { validateBySchema, type SchemaBody } from 'accord-core';
import { generateWorld } from '../src/spec.ts';

const today = new Date('2026-11-23T00:00:00Z');
const goods = (await Bun.file(new URL('../../accord-indexer/examples/goods-indexer/schema.json', import.meta.url)).json()) as SchemaBody;
const food = (await Bun.file(new URL('../../accord-indexer/examples/food-indexer/schema.json', import.meta.url)).json()) as SchemaBody;

test('один seed — один и тот же мир; другой seed — другой', () => {
  expect(JSON.stringify(generateWorld({ seed: 7, today }))).toBe(JSON.stringify(generateWorld({ seed: 7, today })));
  expect(JSON.stringify(generateWorld({ seed: 8, today }))).not.toBe(JSON.stringify(generateWorld({ seed: 7, today })));
});

test('Пхукет: 6 сетей, 8 служб доставки, 12 покупателей; десятки позиций', () => {
  const w = generateWorld({ seed: 42, today });
  expect(w.shops.map(s => s.shop.name)).toEqual(['7-Eleven', 'Big C', 'Makro', 'HomePro', 'Nike', 'Banana IT']);
  expect(w.carriers.map(c => c.card.name)).toEqual(['Grab Express', 'LINE MAN', 'Flash Express', 'KEX Express', 'J&T Express', 'Thailand Post EMS', 'LEX TH', 'Lalamove']);
  expect(w.buyers.length).toBe(12);
  const n = w.shops.reduce((s, x) => s + x.listings.length, 0), v = w.shops.reduce((s, x) => s + x.listings.reduce((a, l) => a + l.variants.length, 0), 0);
  expect(n).toBeGreaterThan(100);
  expect(v).toBeGreaterThan(300);
});

test('каждая позиция проходит схему goods, продуктовые — ещё и строгую food', () => {
  const w = generateWorld({ seed: 42, today });
  for (const s of w.shops) {
    for (const l of s.listings) {
      expect({ code: l.product_code, errors: validateBySchema(goods, 'commerce.listing', l) }).toEqual({ code: l.product_code, errors: [] });
      if (s.schemas.includes('food') && l.category.startsWith('food.')) expect({ code: l.product_code, errors: validateBySchema(food, 'commerce.listing', l) }).toEqual({ code: l.product_code, errors: [] });
    }
    for (const loc of s.locations) expect(validateBySchema(goods, 'commerce.location', loc)).toEqual([]);
    expect(validateBySchema(goods, 'commerce.shop', s.shop)).toEqual([]);
  }
  for (const c of w.carriers) expect(validateBySchema(goods, 'commerce.carrier', c.card)).toEqual([]);
});

test('английский, баты, настоящие районы и индексы Пхукета', () => {
  const w = generateWorld({ seed: 42, today });
  expect(w.currency).toBe('THB');
  const text = JSON.stringify([w.shops.map(s => [s.shop, s.locations, s.listings.map(l => [l.title, l.specs, l.variants.map(v => v.attributes)])]), w.buyers, w.carriers]);
  expect(text).not.toMatch(/[а-яё]/i);
  for (const s of w.shops) for (const l of s.listings) for (const v of l.variants) expect(v.price.currency).toBe('THB');
  for (const b of w.buyers) { expect(b.address.postal_code).toMatch(/^83\d{3}$/); expect(b.address_line).toContain('Phuket 83'); expect(Math.abs(b.zone.lat_e6 - 7_930_000)).toBeLessThan(250_000); }
});

test('цены как на полке: iPhone 16 128 ГБ — 29 900 ฿, кола у 7-Eleven — 17 ฿', () => {
  const w = generateWorld({ seed: 42, today });
  const all = w.shops.flatMap(s => s.listings.map(l => ({ s: s.shop.name, l })));
  const iphone = all.find(x => x.l.title === 'iPhone 16')!.l;
  expect(iphone.variants.find(v => v.attributes.storage_gb === 128)!.price.amount).toBe(29_900_00);
  const coke = all.find(x => x.s === '7-Eleven' && x.l.title === 'Coca-Cola Original')!.l;
  expect(coke.variants[0]!.price.amount).toBeGreaterThanOrEqual(16_00);
  expect(coke.variants[0]!.price.amount).toBeLessThanOrEqual(18_00);
});

test('реалистичность: холодное — с хранением, крупное — большие коробки, хрупкое помечено', () => {
  const w = generateWorld({ seed: 42, today });
  const all = w.shops.flatMap(s => s.listings);
  expect(all.find(l => l.title.includes('Refrigerator'))!.variants[0]!.package.length_mm).toBeGreaterThan(1200);
  expect(all.find(l => l.title.includes('Magnum'))!.variants[0]!.package.storage).toBe('frozen');
  expect(all.filter(l => l.category === 'electronics.laptops').every(l => l.variants.every(v => v.package.fragile))).toBe(true);
  expect(new Set(all.find(l => l.title.includes('Windrunner'))!.variants.map(v => v.attributes.size)).size).toBeGreaterThan(2);
});
