// Находка 1: пропуск на стыке страниц (spec 03 §Порядок выдачи, §Проверка агентом).
import { describe, expect, test, afterAll } from 'bun:test';
import { omissionProof, verifySearchResults, signSearchResponse, type SearchResponse, type SignedRecord } from 'aox-core';
import { nextPageQuery, seamErrors, cursorOmissionProof, type PagedQuery } from '../src/index.ts';
import { world, schema } from './world.ts';

const w = await world('paging');
afterAll(() => w.done());
const ix = await w.indexer('ix');
const schemaId = (await ix.schemas())[0]!.id;
const n = await w.node();
for (const [code, size] of [['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 5]] as const) await n.log.append({ type: 'demo.item', schema: schemaId, body: { code, size } });
await ix.register(n.k.did, n.body);
const q: PagedQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 1 }], sort: [{ path: 'size', dir: 'asc' }], limit: 2 };
const sizeOf = (r: SignedRecord) => (r.body as { size: number }).size;
const recBySize = (s: number) => ix.current(n.k.did).find(c => sizeOf(c.record) === s)!.record;

describe('постраничная выдача с курсором', () => {
  test('честный индексатор: страницы по курсору сшиваются без пропусков, курсор входит в подписанный query_hash', async () => {
    let cur: PagedQuery | null = q, prev: { q: PagedQuery; r: SearchResponse } | null = null;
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

  test('курсор не от этой выдачи — ловится на стыке; неверный курсор — bad_request', async () => {
    const p1 = (await ix.search(q)).response;
    const n2 = nextPageQuery(q, p1)!;
    const forged = { ...n2, after: { ...n2.after!, key: [3] } };              // «последней» объявлена строка c, b пропущена
    expect(seamErrors(q, p1, forged, (await ix.search(forged)).response).join()).toMatch(/курсор — не последняя строка/);
    await expect(ix.search({ ...q, after: { id: 'x' } as never })).rejects.toThrow(/bad_request/);
  });

  test('строка, выброшенная на стыке: по offset доказать нельзя, по курсору — можно', async () => {
    const p1 = (await ix.search(q)).response;                                // a, b
    const hidden = recBySize(3);                                             // c — первая строка второй страницы
    // нечестная вторая страница по offset: d, e вместо c, d — подпись индексатора настоящая
    const byOffset: PagedQuery = { ...q, offset: 2 };
    const honest2 = (await ix.search(byOffset)).response;
    const bad2 = signSearchResponse(ix.keys, { query_hash: honest2.query_hash, at: honest2.at, total: honest2.total, offset: 2,
      items: (await ix.search({ ...q, offset: 3 })).response.items, next_offset: null, authors: honest2.authors });
    const cand = { record: hidden, context: [] };
    expect(omissionProof({ schema, query: q }, p1, cand)).toBeNull();
    expect(omissionProof({ schema, query: byOffset }, bad2, cand)).toBeNull();   // прежняя проверка пропуск не видит
    // та же подмена при курсоре: запрос «после b», ответ без c — c стоит после курсора и до последней строки
    const n2 = nextPageQuery(q, p1)!;
    const honestCur = (await ix.search(n2)).response;
    const badCur = signSearchResponse(ix.keys, { query_hash: honestCur.query_hash, at: honestCur.at, total: honestCur.total, offset: 0,
      items: honestCur.items.filter(i => i.id !== honestCur.items[0]!.id).concat((await ix.search({ ...q, offset: 4 })).response.items), next_offset: null, authors: honestCur.authors });
    expect(seamErrors(q, p1, n2, badCur)).toEqual([]);                       // сам стык формально цел…
    const proof = cursorOmissionProof({ schema, query: n2 }, badCur, cand);   // …но пропуск доказуем
    expect(proof?.record).toBe(honestCur.items[0]!.id);
    expect(proof?.cursor?.id).toBe(p1.items.at(-1)!.id);
    expect(cursorOmissionProof({ schema, query: n2 }, honestCur, cand)).toBeNull();
  });
});
