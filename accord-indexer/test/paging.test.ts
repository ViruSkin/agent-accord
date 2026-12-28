// Finding 1: an omission at a page seam (spec 03 §Result order, §Verification by the agent).
import { describe, expect, test, afterAll } from 'bun:test';
import { omissionProof, verifySearchResults, signSearchResponse, nextPageQuery, seamErrors, type SearchQuery, type SearchResponse, type SignedRecord } from 'accord-core';
import { world, schema } from './world.ts';

const w = await world('paging');
afterAll(() => w.done());
const ix = await w.indexer('ix');
const schemaId = (await ix.schemas())[0]!.id;
const n = await w.node();
for (const [code, size] of [['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 5]] as const) await n.log.append({ type: 'demo.item', schema: schemaId, body: { code, size } });
await ix.register(n.k.did, n.body);
const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 1 }], sort: [{ path: 'size', dir: 'asc' }], limit: 2 };
const sizeOf = (r: SignedRecord) => (r.body as { size: number }).size;
const recBySize = (s: number) => ix.current(n.k.did).find(c => sizeOf(c.record) === s)!.record;

describe('paged results with a cursor', () => {
  test('honest indexer: pages join by cursor without gaps, the cursor is part of the signed query_hash', async () => {
    let cur: SearchQuery | null = q, prev: { q: SearchQuery; r: SearchResponse } | null = null;
    const sizes: number[] = [];
    while (cur) {
      const body = await ix.search(cur);
      const v = verifySearchResults(body, { indexer: ix.did, query: cur, schema });
      if (!v.ok) throw new Error(v.errors.join('; '));
      if (prev) expect(seamErrors(prev.q, prev.r, cur, v.response)).toEqual([]);
      sizes.push(...v.hits.map(h => sizeOf(h.record)));
      prev = { q: cur, r: v.response };
      cur = nextPageQuery(cur, v.response);
    }
    expect(sizes).toEqual([1, 2, 3, 4, 5]);
  });

  test('a cursor not from these results is caught at the seam; an invalid cursor — bad_request', async () => {
    const p1 = (await ix.search(q)).response;
    const n2 = nextPageQuery(q, p1)!;
    const forged = { ...n2, after: { ...n2.after!, key: [3] } };              // row c is declared 'last', b is skipped
    expect(seamErrors(q, p1, forged, (await ix.search(forged)).response).join()).toMatch(/cursor.*last row/);
    await expect(ix.search({ ...q, after: { id: 'x' } as never })).rejects.toThrow(/bad_request/);
  });

  test('a row dropped at the seam is provable: the cursor is part of the signed query', async () => {
    const p1 = (await ix.search(q)).response;                                // a, b
    const hidden = recBySize(3);                                             // c is the first row of the second page
    const cand = { record: hidden, context: [] };
    expect(omissionProof({ schema, query: q }, p1, cand)).toBeNull();        // c comes after the first page — not an omission of that page
    // a dishonest second page: the query is 'after b', the response has d, e without c — the indexer's signature is genuine
    const n2 = nextPageQuery(q, p1)!;
    const honest = (await ix.search(n2)).response;
    const tail = (await ix.search(nextPageQuery(n2, honest)!)).response;
    const bad = signSearchResponse(ix.keys, { query_hash: honest.query_hash, at: honest.at, total: honest.total,
      items: honest.items.filter(i => i.id !== honest.items[0]!.id).concat(tail.items), more: false, authors: honest.authors });
    expect(seamErrors(q, p1, n2, bad)).toEqual([]);                          // the seam itself is formally intact…
    const proof = omissionProof({ schema, query: n2 }, bad, cand);           // …but the omission is provable
    expect(proof?.record).toBe(honest.items[0]!.id);
    expect(omissionProof({ schema, query: n2 }, honest, cand)).toBeNull();
  });

  test('query subscription with a cursor — bad_request', async () => {
    await expect(ix.watchQuery({ ...q, after: nextPageQuery(q, (await ix.search(q)).response)!.after! }, () => {})).rejects.toThrow(/only for search/);
  });
});
