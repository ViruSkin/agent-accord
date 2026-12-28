import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import {
  generateKeyPair, hitSortKey, compareHits, Log, MemoryLogStorage, createMessageServer, replyTo, signRecord, recordId, matchRecord, authorDistance, signSearchResponse,
  queryHash, schemaId, RT_SCHEMA, MT_INDEXER_SCHEMAS, MT_INDEXER_SCHEMA_LIST, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS,
  type SchemaBody, type Json, type SearchQuery, type SignedRecord, type KeyPair,
} from 'accord-core';
import { Agent, type QueryTemplate } from '../src/index.ts';

const dir = new URL('../.test-data/agent/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const stops: { stop(f?: boolean): void }[] = [];
afterAll(() => { stops.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); });
const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`;

// A made-up sphere: bicycle rental.
const schema: SchemaBody = { v: 0, name: 'bikes-demo', version: '1', record_types: {
  'demo.spot': { key: 'code', fields: { code: { type: 'string', required: true }, geo: { type: 'geo', required: true, filter: true } } },
  'demo.bike': { key: 'code', fields: { code: { type: 'string', required: true }, title: { type: 'text', required: true, search: true },
    kind: { type: 'enum', values: ['city', 'mtb'], filter: true },
    sizes: { type: 'array', items: { type: 'object', fields: { props: { type: 'map', filter: true }, price: { type: 'money', filter: 'range', required: true } } } } },
    variants: { field: 'sizes', attributes: 'props', axes: ['frame'] } },
} };

/** Mini indexer on accord-core. mode: honest — plays fair; hide — hides records of the author hidden; junk — slips in records that do not match. */
async function fakeIndexer(records: SignedRecord[], mode: 'honest' | 'hide' | 'junk', hidden?: string) {
  const k = generateKeyPair();
  const log = await Log.open(k, new MemoryLogStorage());
  const sch = await log.append({ type: RT_SCHEMA, body: schema as unknown as Json });
  const sid = schemaId(schema);
  void records;
  const srv = Bun.serve({ port: 0, fetch: createMessageServer(k, {
    [MT_INDEXER_SCHEMAS]: async e => replyTo(k, e, { type: MT_INDEXER_SCHEMA_LIST, body: { schemas: [sch] as unknown as Json } }),
    [MT_INDEXER_SEARCH]: async e => {
      const q = e.body as unknown as SearchQuery;
      let pool = recsBy(sid).filter(r => r.type === q.type);
      if (mode === 'hide') pool = pool.filter(r => r.author !== hidden);
      const items = pool.flatMap(r => {
        const m = mode === 'junk' ? { variants: [0] } : matchRecord(schema, q, r);
        if (!m) return [];
        const ctx = recsBy(sid).filter(x => x.author === r.author && x.type !== q.type);
        const d = authorDistance(schema, q, ctx);
        if (mode !== 'junk' && q.near && (d === null || d > q.near.radius_m)) return [];
        return [{ id: recordId(r), author: r.author, variants: m.variants, distance_m: d, key: hitSortKey(schema, q, r, m.variants, d) }];
      }).sort((x, y) => compareHits(q, x, y));
      const response = signSearchResponse(k, { query_hash: queryHash(q), at: new Date().toISOString(), total: items.length, items, more: false, authors: {} });
      return replyTo(k, e, { type: MT_INDEXER_RESULTS, body: { response, records: recsBy(sid) } as unknown as Json });
    },
  }) });
  stops.push(srv);
  return { k, sid, url: url(srv) };
  function recsBy(s: string) { return world.get(s) ?? []; }
}
const world = new Map<string, SignedRecord[]>();

function shopRecords(k: KeyPair, sid: `sha256:${string}`, geo: { lat_e6: number; lon_e6: number }, bikes: object[]): SignedRecord[] {
  const out: SignedRecord[] = [];
  let prev: `sha256:${string}` | null = null;
  const push = (type: string, body: object) => { const r = signRecord(k, { seq: out.length, prev, type, schema: sid, body: body as never }); prev = recordId(r); out.push(r); };
  push('demo.spot', { code: 's1', geo });
  bikes.forEach(b => push('demo.bike', b));
  return out;
}

const shopA = generateKeyPair(), shopB = generateKeyPair();
const bikes = (prefix: string) => [
  { code: prefix + '1', title: 'City bicycle', kind: 'city', sizes: [{ props: { frame: 'M' }, price: { amount: 30000, currency: 'XTS' } }, { props: { frame: 'L' }, price: { amount: 35000, currency: 'XTS' } }] },
  { code: prefix + '2', title: 'Mountain bicycle', kind: 'mtb', sizes: [{ props: { frame: 'L' }, price: { amount: 60000, currency: 'XTS' } }] },
];

const SID = schemaId(schema);
// all indexers have the same shop records: one schema — one id
world.set(SID, [
  ...shopRecords(shopA, SID, { lat_e6: 50_000_000, lon_e6: 30_000_000 }, bikes('a')),
  ...shopRecords(shopB, SID, { lat_e6: 50_010_000, lon_e6: 30_010_000 }, bikes('b')),
]);
const ix1 = await fakeIndexer([], 'honest');
const ix2 = await fakeIndexer([], 'hide', shopB.did);
const ix3 = await fakeIndexer([], 'junk');

const agent = await Agent.init(dir);
const city: QueryTemplate = { schema: 'bikes-demo', type: 'demo.bike', filters: [{ path: 'kind', op: 'eq', value: 'city' }, { path: 'sizes.props.frame', op: 'eq', value: 'L' }],
  near: { lat_e6: 50_005_000, lon_e6: 30_005_000, radius_m: 5000 }, group: 'variant' };

describe('agent', () => {
  test('an indexer is added, the template is bound to its schema', async () => {
    await agent.addIndexer(ix1.k.did, ix1.url);
    const b = agent.bind(ix1.k.did, city);
    expect(b?.query.schema).toBe(ix1.sid);
    expect(() => agent.bind(ix1.k.did, { ...city, filters: [{ path: 'title', op: 'eq', value: 'x' }] })).toThrow(/not.*filter/);
    expect(agent.bind(ix1.k.did, { ...city, schema: 'no-such' })).toBeNull();
  });

  test('search at an honest indexer: both shops, only variant L', async () => {
    const b = agent.bind(ix1.k.did, city)!;
    const r = await agent.search(ix1.k.did, b.query, b.schema);
    expect(r.errors).toEqual([]);
    expect(r.hits.map(h => h.author).sort()).toEqual([shopA.did, shopB.did].sort());
    expect(r.hits.every(h => h.variants.length === 1 && h.variants[0] === 1)).toBe(true);
    expect(r.hits[0]!.context.map(c => c.type)).toEqual(['demo.spot']);
  });

  test('the indexer slips in records that do not match — the response is rejected', async () => {
    await agent.addIndexer(ix3.k.did, ix3.url);
    const b = agent.bind(ix3.k.did, city)!;
    const r = await agent.search(ix3.k.did, b.query, b.schema);
    expect(r.hits).toEqual([]);
    expect(r.errors.join()).toMatch(/not (match|fit)|outside|variants/);
  });

  test('search everywhere and comparison: who hid what', async () => {
    await agent.addIndexer(ix2.k.did, ix2.url);
    const { outcomes, hits } = await agent.searchEverywhere(city);
    expect(outcomes.length).toBe(3);
    const o1 = outcomes.find(o => o.indexer === ix1.k.did)!, o2 = outcomes.find(o => o.indexer === ix2.k.did)!;
    expect(o1.query.schema).toBe(o2.query.schema);
    expect(o1.hits.length).toBe(2);
    expect(o2.hits.length).toBe(1);   // hid shop B
    expect(hits.length).toBe(2);      // merged results without duplicates
    expect(Agent.compare(outcomes)).toEqual([{ indexer: ix2.k.did, missing: [o1.hits.find(h => h.author === shopB.did)!.id] }]);
  });
});
