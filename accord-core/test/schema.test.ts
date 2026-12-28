import { describe, expect, test } from 'bun:test';
import { schemaErrors, validateBySchema, generateKeyPair, type SchemaBody } from '../src/index.ts';

// Sample schema from a made-up sphere — we test the language, not the sphere.
const books: SchemaBody = {
  v: 0, name: 'library-demo', version: '1',
  record_types: {
    'demo.book': {
      fields: {
        title: { type: 'text', required: true, search: true, max: 200 },
        genre: { type: 'enum', values: ['prose', 'poetry'], filter: true },
        pages: { type: 'integer', min: 1, filter: 'range' },
        price: { type: 'money', filter: 'range' },
        author: { type: 'did' },
        shelf: { type: 'geo' },
        copies: { type: 'array', items: { type: 'object', fields: {
          code: { type: 'string', required: true },
          traits: { type: 'map', filter: true },
        } } },
      },
      variants: { field: 'copies', attributes: 'traits', axes: ['binding', 'language'] },
    },
  },
};

describe('meta-schema', () => {
  test('a valid schema', () => expect(schemaErrors(books)).toEqual([]));

  test('object key', () => {
    expect(schemaErrors({ ...books, record_types: { 'demo.x': { key: 'code', fields: { code: { type: 'string', required: true } } } } })).toEqual([]);
    expect(schemaErrors({ ...books, record_types: { 'demo.x': { key: 'code', fields: { code: { type: 'string' } } } } })[0]).toMatch(/key/);
  });

  test('errors in a schema', () => {
    expect(schemaErrors({ ...books, v: 1 }).length).toBeGreaterThan(0);
    expect(schemaErrors({ ...books, record_types: { 'accord.x': { fields: {} } } })[0]).toMatch(/accord/);
    expect(schemaErrors({ ...books, record_types: { 'demo.x': { fields: { a: { type: 'float' } } } } })[0]).toMatch(/type/);
    expect(schemaErrors({ ...books, record_types: { 'demo.x': { fields: { a: { type: 'string', filter: 'range' } } } } })[0]).toMatch(/range/);
    expect(schemaErrors({ ...books, record_types: { 'demo.x': { fields: { a: { type: 'string' } }, variants: { field: 'a', attributes: 'b', axes: [] } } } }).length).toBeGreaterThan(0);
  });

  test('data against a schema', () => {
    const ok = { title: 'Example', genre: 'prose', pages: 120, price: { amount: 49900, currency: 'XTS' }, author: generateKeyPair().did,
      shelf: { lat_e6: 55_750_000, lon_e6: 37_620_000 }, copies: [{ code: 'A1', traits: { binding: 'hard', language: 'ru', signed: true } }] };
    expect(validateBySchema(books, 'demo.book', ok)).toEqual([]);
    expect(validateBySchema(books, 'demo.book', { genre: 'prose' })).toEqual(['body.title: required field']);
    const bad = validateBySchema(books, 'demo.book', { ...ok, genre: 'drama', pages: 0, price: { amount: 1.5, currency: 'rub' }, extra: 1,
      shelf: { lat_e6: 999_000_000, lon_e6: 0 }, copies: [{ traits: { 'Bad Key': 1 } }] });
    expect(bad.join('\n')).toMatch(/genre/);
    expect(bad.join('\n')).toMatch(/pages/);
    expect(bad.join('\n')).toMatch(/price/);
    expect(bad.join('\n')).toMatch(/extra/);
    expect(bad.join('\n')).toMatch(/shelf/);
    expect(bad.join('\n')).toMatch(/copies\[0\]\.code/);
    expect(bad.join('\n')).toMatch(/traits/);
    expect(validateBySchema(books, 'demo.other', ok)[0]).toMatch(/not described/);
  });
});
