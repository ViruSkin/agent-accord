import { expect, test } from 'bun:test';
import { schemaErrors, validateBySchema, attributesFor, matchRecord, generateKeyPair, signRecord, schemaId, type SchemaBody } from '../src/index.ts';

// Выдуманная схема: каталог деталей конструктора — наборы атрибутов по категориям.
const schema: SchemaBody = { v: 0, name: 'parts', version: '1', record_types: { 'demo.item': {
  key: 'code',
  fields: {
    code: { type: 'string', required: true }, category: { type: 'string', required: true, filter: true },
    specs: { type: 'map', filter: true },
    variants: { type: 'array', required: true, items: { type: 'object', fields: { sku: { type: 'string', required: true }, attributes: { type: 'map', filter: true } } } },
  },
  variants: { field: 'variants', attributes: 'attributes', axes: ['hue', 'studs'] },
  attribute_sets: { by: 'category', listing_field: 'specs', sets: {
    bricks: { listing: { material: { type: 'enum', values: ['abs', 'wood'], required: true }, warnings: { type: 'set', values: ['small_parts', 'sharp'] } },
      variant: { hue: { type: 'string', axis: true }, studs: { type: 'integer', min: 1, max: 64, axis: true } } },
    'bricks.round': { strict: true, variant: { diameter_mm: { type: 'integer', unit: 'мм', required: true } } },
  } },
} } };
const item = (cat: string, specs: object, attrs: object) => ({ code: 'x', category: cat, specs, variants: [{ sku: 'a', attributes: attrs }] });

test('схема с наборами проверяется: ось только из variants.axes, range только для чисел и дат', () => {
  expect(schemaErrors(schema)).toEqual([]);
  const bad = structuredClone(schema) as any;
  bad.record_types['demo.item'].attribute_sets.sets.bricks.listing.material.axis = true;
  bad.record_types['demo.item'].attribute_sets.sets.bricks.variant.hue.filter = 'range';
  expect(schemaErrors(bad).join(' ')).toMatch(/ось.*range|range.*ось/s);
});

test('наборы: общий и уточнённый сливаются', () => {
  const e = attributesFor(schema.record_types['demo.item']!.attribute_sets!, 'bricks.round.big');
  expect(e.matched).toEqual(['bricks', 'bricks.round']);
  expect(Object.keys(e.variant).sort()).toEqual(['diameter_mm', 'hue', 'studs']);
  expect(e.strict).toBe(true);
});

test('данные проверяются по наборам категории', () => {
  expect(validateBySchema(schema, 'demo.item', item('bricks', { material: 'abs', warnings: ['small_parts'] }, { hue: 'red', studs: 4, extra: 1 }))).toEqual([]);   // не strict — лишнее можно
  expect(validateBySchema(schema, 'demo.item', item('bricks', {}, { studs: 100 })).join(' ')).toMatch(/material.*обязательный.*studs.*не больше 64/s);
  expect(validateBySchema(schema, 'demo.item', item('bricks', { material: 'abs', warnings: ['loud'] }, {})).join(' ')).toMatch(/warnings: список/);
  expect(validateBySchema(schema, 'demo.item', item('bricks.round', { material: 'wood' }, { hue: 'red', extra: 1 })).join(' ')).toMatch(/diameter_mm.*обязательный.*extra.*не описан/s);
  expect(validateBySchema(schema, 'demo.item', item('gears', {}, { anything: 'ok' }))).toEqual([]);   // нет набора — проверок нет
});

test('поиск: «ни одного из» по списку значений', () => {
  const k = generateKeyPair();
  const rec = (warnings: string[]) => signRecord(k, { seq: 0, prev: null, schema: schemaId(schema), type: 'demo.item', body: item('bricks', { material: 'abs', warnings }, { hue: 'red', studs: 2 }) as never });
  const q = { v: 0 as const, schema: schemaId(schema), type: 'demo.item', filters: [{ path: 'specs.warnings', op: 'none' as const, values: ['small_parts'] }] };
  expect(matchRecord(schema, q, rec(['sharp']))).not.toBeNull();
  expect(matchRecord(schema, q, rec(['small_parts', 'sharp']))).toBeNull();
  expect(matchRecord(schema, q, rec([]))).not.toBeNull();
});
