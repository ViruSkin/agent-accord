import { expect, test } from 'bun:test';
import { schemaErrors, validateBySchema, attributesFor, matchRecord, generateKeyPair, signRecord, schemaId, type SchemaBody } from '../src/index.ts';

// Made-up schema: a catalog of building set parts — attribute sets by category.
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
    'bricks.round': { strict: true, variant: { diameter_mm: { type: 'integer', unit: 'mm', required: true } } },
  } },
} } };
const item = (cat: string, specs: object, attrs: object) => ({ code: 'x', category: cat, specs, variants: [{ sku: 'a', attributes: attrs }] });

test('a schema with sets is checked: an axis only from variants.axes, range only for numbers and dates', () => {
  expect(schemaErrors(schema)).toEqual([]);
  const bad = structuredClone(schema) as any;
  bad.record_types['demo.item'].attribute_sets.sets.bricks.listing.material.axis = true;
  bad.record_types['demo.item'].attribute_sets.sets.bricks.variant.hue.filter = 'range';
  expect(schemaErrors(bad).join(' ')).toMatch(/axis.*range|range.*axis/s);
});

test('sets: the general and the specific one are merged', () => {
  const e = attributesFor(schema.record_types['demo.item']!.attribute_sets!, 'bricks.round.big');
  expect(e.matched).toEqual(['bricks', 'bricks.round']);
  expect(Object.keys(e.variant).sort()).toEqual(['diameter_mm', 'hue', 'studs']);
  expect(e.strict).toBe(true);
});

test('data is checked against the sets of the category', () => {
  expect(validateBySchema(schema, 'demo.item', item('bricks', { material: 'abs', warnings: ['small_parts'] }, { hue: 'red', studs: 4, extra: 1 }))).toEqual([]);   // not strict — extra is allowed
  expect(validateBySchema(schema, 'demo.item', item('bricks', {}, { studs: 100 })).join(' ')).toMatch(/material.*required.*studs.*at most 64/s);
  expect(validateBySchema(schema, 'demo.item', item('bricks', { material: 'abs', warnings: ['loud'] }, {})).join(' ')).toMatch(/warnings: a list/);
  expect(validateBySchema(schema, 'demo.item', item('bricks.round', { material: 'wood' }, { hue: 'red', extra: 1 })).join(' ')).toMatch(/diameter_mm.*required.*extra.*not described/s);
  expect(validateBySchema(schema, 'demo.item', item('gears', {}, { anything: 'ok' }))).toEqual([]);   // no set — no checks
});

test('search: "none of" by a list of values', () => {
  const k = generateKeyPair();
  const rec = (warnings: string[]) => signRecord(k, { seq: 0, prev: null, schema: schemaId(schema), type: 'demo.item', body: item('bricks', { material: 'abs', warnings }, { hue: 'red', studs: 2 }) as never });
  const q = { v: 0 as const, schema: schemaId(schema), type: 'demo.item', filters: [{ path: 'specs.warnings', op: 'none' as const, values: ['small_parts'] }] };
  expect(matchRecord(schema, q, rec(['sharp']))).not.toBeNull();
  expect(matchRecord(schema, q, rec(['small_parts', 'sharp']))).toBeNull();
  expect(matchRecord(schema, q, rec([]))).not.toBeNull();
});
