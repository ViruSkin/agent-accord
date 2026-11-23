import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signRecord, recordId, queryErrors, matchRecord, distanceM, authorDistance, signSearchResponse, queryHash,
  verifySearchResults, type SchemaBody, type SearchQuery, type SignedRecord } from '../src/index.ts';

// Выдуманная сфера: прокат инструмента. Язык поиска не должен зависеть от торговли.
const S = 'sha256:' + '1'.repeat(64) as `sha256:${string}`;
const schema: SchemaBody = { v: 0, name: 'rental-demo', version: '1', record_types: {
  'demo.point': { key: 'code', fields: { code: { type: 'string', required: true }, geo: { type: 'geo', required: true, filter: true } } },
  'demo.tool': { key: 'code', fields: {
    code: { type: 'string', required: true },
    title: { type: 'text', required: true, search: true },
    kind: { type: 'enum', values: ['drill', 'saw'], filter: true },
    since: { type: 'datetime', filter: 'range' },
    options: { type: 'array', items: { type: 'object', fields: {
      props: { type: 'map', filter: true },
      price: { type: 'money', filter: 'range', required: true },
    } } },
  }, variants: { field: 'options', attributes: 'props', axes: ['power', 'color'] } },
} };

const a = generateKeyPair(), b = generateKeyPair(), ix = generateKeyPair();
const rec = (k: typeof a, seq: number, type: string, body: object) => signRecord(k, { seq, prev: seq ? ('sha256:' + '0'.repeat(64)) as never : null, type, schema: S, body: body as never });
const drill = rec(a, 0, 'demo.tool', { code: 'd1', title: 'Дрель ударная', kind: 'drill', since: '2026-01-01T00:00:00Z', options: [
  { props: { power: 600, color: 'blue' }, price: { amount: 50000, currency: 'XTS' } },
  { props: { power: 900, color: 'red' }, price: { amount: 80000, currency: 'XTS' } } ] });
const saw = rec(b, 0, 'demo.tool', { code: 's1', title: 'Пила дисковая', kind: 'saw', options: [{ props: { power: 1200, color: 'red' }, price: { amount: 120000, currency: 'XTS' } }] });
const pointA = rec(a, 1, 'demo.point', { code: 'p', geo: { lat_e6: 59_930_000, lon_e6: 30_360_000 } });
const pointB = rec(b, 1, 'demo.point', { code: 'p', geo: { lat_e6: 55_750_000, lon_e6: 37_620_000 } });
const q = (extra: Partial<SearchQuery>): SearchQuery => ({ v: 0, schema: S, type: 'demo.tool', ...extra });

describe('язык запросов', () => {
  test('проверка запроса по схеме', () => {
    expect(queryErrors(schema, q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }, { path: 'options.props.power', op: 'range', min: 500 }] }))).toEqual([]);
    expect(queryErrors(schema, q({ filters: [{ path: 'title', op: 'eq', value: 'x' }] }))[0]).toMatch(/не для фильтра/);
    expect(queryErrors(schema, q({ filters: [{ path: 'nope', op: 'eq', value: 'x' }] }))[0]).toMatch(/нет поля/);
    expect(queryErrors(schema, q({ filters: [{ path: 'options.price', op: 'range', min: 1 }] }))[0]).toMatch(/currency/);
    expect(queryErrors(schema, q({ filters: [{ path: 'kind', op: 'range', min: 1 }] }))[0]).toMatch(/range/);
    expect(queryErrors(schema, q({ limit: 1000 }))[0]).toMatch(/limit/);
  });

  test('фильтры, текст, варианты', () => {
    expect(matchRecord(schema, q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }] }), drill)?.variants).toEqual([0, 1]);
    expect(matchRecord(schema, q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }] }), saw)).toBeNull();
    expect(matchRecord(schema, q({ text: 'ДРЕЛЬ удар' }), drill)).not.toBeNull();
    expect(matchRecord(schema, q({ text: 'дрель пила' }), drill)).toBeNull();
    // фильтры по вариантам применяются к одному и тому же варианту
    expect(matchRecord(schema, q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }, { path: 'options.props.power', op: 'range', max: 700 }] }), drill)).toBeNull();
    expect(matchRecord(schema, q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }] }), drill)?.variants).toEqual([1]);
    expect(matchRecord(schema, q({ filters: [{ path: 'options.price', op: 'range', max: 60000, currency: 'XTS' }] }), drill)?.variants).toEqual([0]);
    expect(matchRecord(schema, q({ filters: [{ path: 'options.price', op: 'range', max: 60000, currency: 'EUR' }] }), drill)).toBeNull();
    expect(matchRecord(schema, q({ filters: [{ path: 'since', op: 'range', min: '2025-06-01T00:00:00Z' }] }), drill)).not.toBeNull();
    expect(matchRecord(schema, q({ filters: [{ path: 'kind', op: 'in', values: ['saw', 'drill'] }] }), saw)).not.toBeNull();
  });

  test('зона поиска', () => {
    expect(distanceM({ lat_e6: 0, lon_e6: 0 }, { lat_e6: 1_000_000, lon_e6: 0 })).toBe(111195);
    const near = { lat_e6: 59_931_000, lon_e6: 30_361_000, radius_m: 5000 };
    expect(authorDistance(schema, q({ near }), [pointA])).toBeLessThan(200);
    expect(authorDistance(schema, q({ near }), [pointB])).toBeGreaterThan(600_000);
  });
});

describe('подписанный ответ', () => {
  const query = q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }], near: { lat_e6: 59_931_000, lon_e6: 30_361_000, radius_m: 5000 } });
  const resp = (items: { rec: SignedRecord; variants: number[] }[]) => signSearchResponse(ix, {
    query_hash: queryHash(query), at: new Date().toISOString(), total: items.length, offset: 0, next_offset: null,
    items: items.map(x => ({ id: recordId(x.rec), author: x.rec.author, variants: x.variants, distance_m: 100 })), authors: {},
  });

  test('честный ответ проходит, записи и контекст на месте', () => {
    const r = verifySearchResults({ response: resp([{ rec: drill, variants: [1] }]), records: [drill, pointA] }, { indexer: ix.did, query, schema });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.hits[0]!.context.map(c => c.type)).toEqual(['demo.point']);
  });

  test('индексатор подсунул лишнее или чужое — агент видит', () => {
    const wrongVariant = verifySearchResults({ response: resp([{ rec: drill, variants: [0] }]), records: [drill, pointA] }, { indexer: ix.did, query, schema });
    expect(wrongVariant.ok).toBe(false);
    const outOfZone = verifySearchResults({ response: resp([{ rec: saw, variants: [0] }]), records: [saw, pointB] }, { indexer: ix.did, query, schema });
    expect(outOfZone.ok).toBe(false);
    const forged = verifySearchResults({ response: resp([{ rec: drill, variants: [1] }]), records: [{ ...drill, body: { ...(drill.body as object), title: 'x' } }, pointA] }, { indexer: ix.did, query, schema });
    expect(forged.ok).toBe(false);
    const otherQuery = verifySearchResults({ response: resp([]), records: [] }, { indexer: ix.did, query: { ...query, text: 'другой' }, schema });
    expect(otherQuery.ok).toBe(false);
    const otherIndexer = verifySearchResults({ response: resp([]), records: [] }, { indexer: generateKeyPair().did, query, schema });
    expect(otherIndexer.ok).toBe(false);
  });
});
