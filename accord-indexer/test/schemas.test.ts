// Example schemas: the general goods and the grocery food.
import { expect, test } from 'bun:test';
import { schemaErrors, validateBySchema, type SchemaBody } from 'accord-core';

const load = async (p: string) => (await Bun.file(new URL(p, import.meta.url)).json()) as SchemaBody;
const goods = await load('../examples/goods-indexer/schema.json');
const food = await load('../examples/food-indexer/schema.json');
const pkg = { weight_g: 1030, length_mm: 70, width_mm: 70, height_mm: 240, storage: 'cold' };
const kefir = { product_code: 'kefir-1', title: 'Kefir 2,5%', category: 'food.dairy', sale_unit: 'packed', measure: { unit: 'ml' },
  delivery_constraints: { max_hours: 6 },
  specs: { composition: 'standardized milk, starter culture', allergens: ['milk'], storage: 'cold', shelf_life_days: 10, energy_kcal: 53, protein_mg: 2900, fat_mg: 2500, carbs_mg: 4000, fat_pct10: 25 },
  variants: [{ sku: 'kefir-1-930', attributes: { volume: 930, best_before: '2026-12-03' }, quantity: 930, price: { amount: 10900, currency: 'RUB' }, package: pkg }] };

test('both schemas are valid', () => {
  expect(schemaErrors(goods)).toEqual([]);
  expect(schemaErrors(food)).toEqual([]);
});

test('one listing fits both schemas; the grocery one is stricter', () => {
  expect(validateBySchema(goods, 'commerce.listing', kefir)).toEqual([]);
  expect(validateBySchema(food, 'commerce.listing', kefir)).toEqual([]);
  const thin = { ...kefir, specs: { storage: 'cold' } };
  expect(validateBySchema(goods, 'commerce.listing', thin)).toEqual([]);                    // enough for the general one
  expect(validateBySchema(food, 'commerce.listing', thin).join(' ')).toMatch(/allergens.*required/);
  const extra = { ...kefir, specs: { ...kefir.specs, color: 'white' } };
  expect(validateBySchema(food, 'commerce.listing', extra).join(' ')).toMatch(/color: .*not described/);
});

test('clothing: size from the grid, shoes have a European size', () => {
  const jacket = (attrs: object, cat = 'apparel.outerwear') => ({ product_code: 'j', title: 'Jacket', category: cat, sale_unit: 'piece', specs: { gender: 'women', season: 'demi' },
    variants: [{ sku: 'j-1', attributes: attrs, price: { amount: 799000, currency: 'RUB' }, package: { weight_g: 900, length_mm: 400, width_mm: 300, height_mm: 80 } }] });
  expect(validateBySchema(goods, 'commerce.listing', jacket({ size: 'M', size_ru: 46, color: 'blue' }))).toEqual([]);
  expect(validateBySchema(goods, 'commerce.listing', jacket({ size: 'XM' })).join(' ')).toMatch(/size: one of/);
  expect(validateBySchema(goods, 'commerce.listing', jacket({ size_eu: 60 }, 'apparel.shoes')).join(' ')).toMatch(/size_eu: (at most|no more than|not more than) 50/);
});

test('electronics: the warranty is required', () => {
  const laptop = { product_code: 'nb', title: 'Laptop', category: 'electronics.laptops', sale_unit: 'piece', specs: { model: 'X1', screen_in10: 156, ram_gb: 16 },
    variants: [{ sku: 'nb-512', attributes: { storage_gb: 512 }, price: { amount: 7_990_000, currency: 'RUB' }, package: { weight_g: 2600, length_mm: 450, width_mm: 330, height_mm: 70, fragile: true } }] };
  expect(validateBySchema(goods, 'commerce.listing', laptop).join(' ')).toMatch(/warranty_months: required/);
  expect(validateBySchema(goods, 'commerce.listing', { ...laptop, specs: { ...laptop.specs, warranty_months: 12 } })).toEqual([]);
});
