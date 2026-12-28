import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signRecord, recordId, queryErrors, matchRecord, distanceM, authorDistance, signSearchResponse, queryHash,
  verifySearchResults, hitSortKey, hitDistance, compareHits, omissionProof, nextPageQuery, seamErrors, type SchemaBody, type SearchQuery, type SignedRecord } from '../src/index.ts';

// Made-up sphere: tool rental. The search language must not depend on commerce.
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
const drill = rec(a, 0, 'demo.tool', { code: 'd1', title: 'Impact drill Ünal', kind: 'drill', since: '2026-01-01T00:00:00Z', options: [
  { props: { power: 600, color: 'blue' }, price: { amount: 50000, currency: 'XTS' } },
  { props: { power: 900, color: 'red' }, price: { amount: 80000, currency: 'XTS' } } ] });
const saw = rec(b, 0, 'demo.tool', { code: 's1', title: 'Circular saw', kind: 'saw', options: [{ props: { power: 1200, color: 'red' }, price: { amount: 120000, currency: 'XTS' } }] });
const pointA = rec(a, 1, 'demo.point', { code: 'p', geo: { lat_e6: 59_930_000, lon_e6: 30_360_000 } });
const pointB = rec(b, 1, 'demo.point', { code: 'p', geo: { lat_e6: 55_750_000, lon_e6: 37_620_000 } });
const q = (extra: Partial<SearchQuery>): SearchQuery => ({ v: 0, schema: S, type: 'demo.tool', ...extra });

describe('query language', () => {
  test('checking a query against the schema', () => {
    expect(queryErrors(schema, q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }, { path: 'options.props.power', op: 'range', min: 500 }] }))).toEqual([]);
    expect(queryErrors(schema, q({ filters: [{ path: 'title', op: 'eq', value: 'x' }] }))[0]).toMatch(/not for filtering/);
    expect(queryErrors(schema, q({ filters: [{ path: 'nope', op: 'eq', value: 'x' }] }))[0]).toMatch(/no field/);
    expect(queryErrors(schema, q({ filters: [{ path: 'options.price', op: 'range', min: 1 }] }))[0]).toMatch(/currency/);
    expect(queryErrors(schema, q({ filters: [{ path: 'kind', op: 'range', min: 1 }] }))[0]).toMatch(/range/);
    expect(queryErrors(schema, q({ limit: 1000 }))[0]).toMatch(/limit/);
  });

  test('filters, text, variants', () => {
    expect(matchRecord(schema, q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }] }), drill)?.variants).toEqual([0, 1]);
    expect(matchRecord(schema, q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }] }), saw)).toBeNull();
    expect(matchRecord(schema, q({ text: 'ÜNAL imp' }), drill)).not.toBeNull();
    expect(matchRecord(schema, q({ text: 'drill saw' }), drill)).toBeNull();
    // variant filters apply to one and the same variant
    expect(matchRecord(schema, q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }, { path: 'options.props.power', op: 'range', max: 700 }] }), drill)).toBeNull();
    expect(matchRecord(schema, q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }] }), drill)?.variants).toEqual([1]);
    expect(matchRecord(schema, q({ filters: [{ path: 'options.price', op: 'range', max: 60000, currency: 'XTS' }] }), drill)?.variants).toEqual([0]);
    expect(matchRecord(schema, q({ filters: [{ path: 'options.price', op: 'range', max: 60000, currency: 'EUR' }] }), drill)).toBeNull();
    expect(matchRecord(schema, q({ filters: [{ path: 'since', op: 'range', min: '2025-06-01T00:00:00Z' }] }), drill)).not.toBeNull();
    expect(matchRecord(schema, q({ filters: [{ path: 'kind', op: 'in', values: ['saw', 'drill'] }] }), saw)).not.toBeNull();
  });

  test('search area', () => {
    expect(distanceM({ lat_e6: 0, lon_e6: 0 }, { lat_e6: 1_000_000, lon_e6: 0 })).toBe(111195);
    const near = { lat_e6: 59_931_000, lon_e6: 30_361_000, radius_m: 5000 };
    expect(authorDistance(schema, q({ near }), [pointA])).toBeLessThan(200);
    expect(authorDistance(schema, q({ near }), [pointB])).toBeGreaterThan(600_000);
  });
});

describe('signed response', () => {
  const query = q({ filters: [{ path: 'options.props.color', op: 'eq', value: 'red' }], near: { lat_e6: 59_931_000, lon_e6: 30_361_000, radius_m: 5000 } });
  const resp = (items: { rec: SignedRecord; variants: number[] }[]) => signSearchResponse(ix, {
    query_hash: queryHash(query), at: new Date().toISOString(), total: items.length, more: false,
    items: items.map(x => { const d = hitDistance(schema, query, x.rec, [x.rec, pointA]); return { id: recordId(x.rec), author: x.rec.author, variants: x.variants, distance_m: d, key: hitSortKey(schema, query, x.rec, x.variants, d) }; }), authors: {},
  });

  test('an honest response passes, records and context are in place', () => {
    const r = verifySearchResults({ response: resp([{ rec: drill, variants: [1] }]), records: [drill, pointA] }, { indexer: ix.did, query, schema });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.hits[0]!.context.map(c => c.type)).toEqual(['demo.point']);
  });

  test('the indexer slipped in something extra or foreign — the agent sees it', () => {
    const wrongVariant = verifySearchResults({ response: resp([{ rec: drill, variants: [0] }]), records: [drill, pointA] }, { indexer: ix.did, query, schema });
    expect(wrongVariant.ok).toBe(false);
    const outOfZone = verifySearchResults({ response: resp([{ rec: saw, variants: [0] }]), records: [saw, pointB] }, { indexer: ix.did, query, schema });
    expect(outOfZone.ok).toBe(false);
    const forged = verifySearchResults({ response: resp([{ rec: drill, variants: [1] }]), records: [{ ...drill, body: { ...(drill.body as object), title: 'x' } }, pointA] }, { indexer: ix.did, query, schema });
    expect(forged.ok).toBe(false);
    const otherQuery = verifySearchResults({ response: resp([]), records: [] }, { indexer: ix.did, query: { ...query, text: 'another' }, schema });
    expect(otherQuery.ok).toBe(false);
    const otherIndexer = verifySearchResults({ response: resp([]), records: [] }, { indexer: generateKeyPair().did, query, schema });
    expect(otherIndexer.ok).toBe(false);
  });
});

describe('result order', () => {
  // four tools of one rental shop, the location is pointA
  const tools = [70000, 30000, 50000, 30000].map((amount, i) => rec(a, 10 + i, 'demo.tool', { code: `t${i}`, title: `Tool ${i}`, kind: 'drill',
    options: [{ props: { power: 500 + i, color: 'red' }, price: { amount, currency: 'XTS' } }] }));
  const query = q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }], sort: [{ path: 'options.price', currency: 'XTS' }], limit: 2 });
  const row = (r: SignedRecord, qq: SearchQuery = query) => ({ id: recordId(r), author: r.author, variants: [0], distance_m: null, key: hitSortKey(schema, qq, r, [0], null) });
  const honest = (qq: SearchQuery = query) => tools.map(r => row(r, qq)).sort((x, y) => compareHits(qq, x, y));
  const page = (items: ReturnType<typeof row>[], more: boolean, qq: SearchQuery = query) => signSearchResponse(ix, {
    query_hash: queryHash(qq), at: new Date().toISOString(), total: 4, more, items, authors: {} });

  test('a query with sort is checked against the schema', () => {
    expect(queryErrors(schema, query)).toEqual([]);
    expect(queryErrors(schema, q({ sort: [{ path: 'options.price' }] }))[0]).toMatch(/currency/);
    expect(queryErrors(schema, q({ sort: [{ by: 'distance' }] }))[0]).toMatch(/near/);
    expect(queryErrors(schema, q({ sort: [{ path: 'title' }] }))[0]).toMatch(/not for filtering/);
    expect(queryErrors(schema, q({ sort: [{ path: 'kind', dir: 'up' as never }] }))[0]).toMatch(/asc/);
  });

  test('the key comes from the record; equal prices — by id; desc reverses the key but not the id', () => {
    const h = honest();
    expect(h.map(x => x.key[0])).toEqual([30000, 30000, 50000, 70000]);
    expect(h[0]!.id < h[1]!.id).toBe(true);
    const qd = { ...query, sort: [{ path: 'options.price', dir: 'desc' as const, currency: 'XTS' }] };
    expect(honest(qd).map(x => x.key[0])).toEqual([70000, 50000, 30000, 30000]);
    // an amount in another currency has no value and goes last
    const eur = rec(b, 20, 'demo.tool', { code: 'e', title: 'e', kind: 'drill', options: [{ props: { power: 1 }, price: { amount: 1, currency: 'EUR' } }] });
    expect(hitSortKey(schema, query, eur, [0], null)).toEqual([null]);
    expect(compareHits(query, row(eur), honest()[3]!)).toBe(1);
  });

  test('an honest first page passes; a reordered one or one with a foreign key does not', () => {
    const h = honest();
    expect(verifySearchResults({ response: page(h.slice(0, 2), true), records: tools }, { indexer: ix.did, query, schema }).ok).toBe(true);
    const swapped = verifySearchResults({ response: page([h[1]!, h[0]!], true), records: tools }, { indexer: ix.did, query, schema });
    expect(swapped.ok).toBe(false);
    if (!swapped.ok) expect(swapped.errors.join()).toMatch(/not in query order/);
    // "lift" an expensive product to the top by forging its key
    const lifted = verifySearchResults({ response: page([{ ...h[3]!, key: [1] }, h[0]!], true), records: tools }, { indexer: ix.did, query, schema });
    expect(lifted.ok).toBe(false);
    if (!lifted.ok) expect(lifted.errors.join()).toMatch(/sort key/);
  });

  test('an omission inside a page is a signed proof; pages go one after another and in order', () => {
    const h = honest();
    // the first page has a product for 50,000 instead of the second cheap one: the cheap one is hidden
    const hidden = page([h[0]!, h[2]!], true);
    const cheap = tools.find(r => recordId(r) === h[1]!.id)!;
    const proof = omissionProof({ schema, query }, hidden, { record: cheap, context: [] });
    expect(proof?.record).toBe(h[1]!.id);
    expect(proof?.before?.id).toBe(h[0]!.id);
    expect(proof?.after?.id).toBe(h[2]!.id);
    // an honest page: the expensive product stands after it — this is not an omission
    const dear = tools.find(r => recordId(r) === h[3]!.id)!;
    expect(omissionProof({ schema, query }, page(h.slice(0, 2), true), { record: dear, context: [] })).toBeNull();
    // the second page is by the cursor: strictly after the last row of the first
    const p1 = page(h.slice(0, 2), true);
    const q2 = nextPageQuery(query, p1)!;
    expect(q2.after?.id).toBe(h[1]!.id);
    expect(queryErrors(schema, q2)).toEqual([]);
    const p2 = page(h.slice(2), false, q2);
    expect(verifySearchResults({ response: p2, records: tools }, { indexer: ix.did, query: q2, schema }).ok).toBe(true);
    expect(seamErrors(query, p1, q2, p2)).toEqual([]);
    expect(nextPageQuery(q2, p2)).toBeNull();
    // the second page starts before the cursor — the response does not pass, nor does the boundary
    const p2bad = page([h[0]!, h[3]!], false, q2);
    expect(verifySearchResults({ response: p2bad, records: tools }, { indexer: ix.did, query: q2, schema }).ok).toBe(false);
    expect(seamErrors(query, p1, q2, p2bad).join()).toMatch(/not after the cursor/);
    // a row at the boundary is dropped: the second page without 50,000 — the signed cursor makes the omission provable
    const gap = page([h[3]!], false, q2);
    const mid = tools.find(r => recordId(r) === h[2]!.id)!;
    expect(seamErrors(query, p1, q2, gap)).toEqual([]);
    const pr = omissionProof({ schema, query: q2 }, gap, { record: mid, context: [] });
    expect(pr?.record).toBe(h[2]!.id);
    expect(pr?.after?.id).toBe(h[3]!.id);
    // but a row before the cursor is not an omission of this page
    expect(omissionProof({ schema, query: q2 }, gap, { record: cheap, context: [] })).toBeNull();
    // the cursor is not of the last row of the previous page, a garbage cursor
    expect(seamErrors(query, p1, { ...q2, after: { ...q2.after!, id: h[0]!.id } }, p2).join()).toMatch(/not the last row/);
    expect(queryErrors(schema, { ...query, after: { id: 'x' } as never }).join()).toMatch(/after/);
    expect(queryErrors(schema, { ...query, offset: 2 } as never).join()).toMatch(/offset: extra/);
  });
});
