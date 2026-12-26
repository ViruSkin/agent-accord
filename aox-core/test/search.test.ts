import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signRecord, recordId, queryErrors, matchRecord, distanceM, authorDistance, signSearchResponse, queryHash,
  verifySearchResults, hitSortKey, hitDistance, compareHits, omissionProof, nextPageQuery, seamErrors, type SchemaBody, type SearchQuery, type SignedRecord } from '../src/index.ts';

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
    query_hash: queryHash(query), at: new Date().toISOString(), total: items.length, more: false,
    items: items.map(x => { const d = hitDistance(schema, query, x.rec, [x.rec, pointA]); return { id: recordId(x.rec), author: x.rec.author, variants: x.variants, distance_m: d, key: hitSortKey(schema, query, x.rec, x.variants, d) }; }), authors: {},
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

describe('порядок выдачи', () => {
  // четыре инструмента одного проката, точка — pointA
  const tools = [70000, 30000, 50000, 30000].map((amount, i) => rec(a, 10 + i, 'demo.tool', { code: `t${i}`, title: `Инструмент ${i}`, kind: 'drill',
    options: [{ props: { power: 500 + i, color: 'red' }, price: { amount, currency: 'XTS' } }] }));
  const query = q({ filters: [{ path: 'kind', op: 'eq', value: 'drill' }], sort: [{ path: 'options.price', currency: 'XTS' }], limit: 2 });
  const row = (r: SignedRecord, qq: SearchQuery = query) => ({ id: recordId(r), author: r.author, variants: [0], distance_m: null, key: hitSortKey(schema, qq, r, [0], null) });
  const honest = (qq: SearchQuery = query) => tools.map(r => row(r, qq)).sort((x, y) => compareHits(qq, x, y));
  const page = (items: ReturnType<typeof row>[], more: boolean, qq: SearchQuery = query) => signSearchResponse(ix, {
    query_hash: queryHash(qq), at: new Date().toISOString(), total: 4, more, items, authors: {} });

  test('запрос с sort проверяется по схеме', () => {
    expect(queryErrors(schema, query)).toEqual([]);
    expect(queryErrors(schema, q({ sort: [{ path: 'options.price' }] }))[0]).toMatch(/currency/);
    expect(queryErrors(schema, q({ sort: [{ by: 'distance' }] }))[0]).toMatch(/near/);
    expect(queryErrors(schema, q({ sort: [{ path: 'title' }] }))[0]).toMatch(/не для фильтра/);
    expect(queryErrors(schema, q({ sort: [{ path: 'kind', dir: 'up' as never }] }))[0]).toMatch(/asc/);
  });

  test('ключ — из записи; равные цены — по id; desc переворачивает ключ, но не id', () => {
    const h = honest();
    expect(h.map(x => x.key[0])).toEqual([30000, 30000, 50000, 70000]);
    expect(h[0]!.id < h[1]!.id).toBe(true);
    const qd = { ...query, sort: [{ path: 'options.price', dir: 'desc' as const, currency: 'XTS' }] };
    expect(honest(qd).map(x => x.key[0])).toEqual([70000, 50000, 30000, 30000]);
    // сумма в другой валюте — без значения, в конец
    const eur = rec(b, 20, 'demo.tool', { code: 'e', title: 'e', kind: 'drill', options: [{ props: { power: 1 }, price: { amount: 1, currency: 'EUR' } }] });
    expect(hitSortKey(schema, query, eur, [0], null)).toEqual([null]);
    expect(compareHits(query, row(eur), honest()[3]!)).toBe(1);
  });

  test('честная первая страница проходит; переставленная или с чужим ключом — нет', () => {
    const h = honest();
    expect(verifySearchResults({ response: page(h.slice(0, 2), true), records: tools }, { indexer: ix.did, query, schema }).ok).toBe(true);
    const swapped = verifySearchResults({ response: page([h[1]!, h[0]!], true), records: tools }, { indexer: ix.did, query, schema });
    expect(swapped.ok).toBe(false);
    if (!swapped.ok) expect(swapped.errors.join()).toMatch(/не по порядку/);
    // «поднять» дорогой товар наверх, подделав его ключ
    const lifted = verifySearchResults({ response: page([{ ...h[3]!, key: [1] }, h[0]!], true), records: tools }, { indexer: ix.did, query, schema });
    expect(lifted.ok).toBe(false);
    if (!lifted.ok) expect(lifted.errors.join()).toMatch(/ключ порядка/);
  });

  test('пропуск внутри страницы — подписанное доказательство; страницы — подряд и по порядку', () => {
    const h = honest();
    // на первой странице вместо второго дешёвого — товар за 50 000: дешёвый скрыт
    const hidden = page([h[0]!, h[2]!], true);
    const cheap = tools.find(r => recordId(r) === h[1]!.id)!;
    const proof = omissionProof({ schema, query }, hidden, { record: cheap, context: [] });
    expect(proof?.record).toBe(h[1]!.id);
    expect(proof?.before?.id).toBe(h[0]!.id);
    expect(proof?.after?.id).toBe(h[2]!.id);
    // честная страница: дорогой товар стоит после неё — это не пропуск
    const dear = tools.find(r => recordId(r) === h[3]!.id)!;
    expect(omissionProof({ schema, query }, page(h.slice(0, 2), true), { record: dear, context: [] })).toBeNull();
    // вторая страница — по курсору: строго после последней строки первой
    const p1 = page(h.slice(0, 2), true);
    const q2 = nextPageQuery(query, p1)!;
    expect(q2.after?.id).toBe(h[1]!.id);
    expect(queryErrors(schema, q2)).toEqual([]);
    const p2 = page(h.slice(2), false, q2);
    expect(verifySearchResults({ response: p2, records: tools }, { indexer: ix.did, query: q2, schema }).ok).toBe(true);
    expect(seamErrors(query, p1, q2, p2)).toEqual([]);
    expect(nextPageQuery(q2, p2)).toBeNull();
    // вторая страница начинается до курсора — ответ не проходит, стык тоже
    const p2bad = page([h[0]!, h[3]!], false, q2);
    expect(verifySearchResults({ response: p2bad, records: tools }, { indexer: ix.did, query: q2, schema }).ok).toBe(false);
    expect(seamErrors(query, p1, q2, p2bad).join()).toMatch(/не после курсора/);
    // строка на стыке выброшена: вторая страница без 50 000 — подписанный курсор делает пропуск доказуемым
    const gap = page([h[3]!], false, q2);
    const mid = tools.find(r => recordId(r) === h[2]!.id)!;
    expect(seamErrors(query, p1, q2, gap)).toEqual([]);
    const pr = omissionProof({ schema, query: q2 }, gap, { record: mid, context: [] });
    expect(pr?.record).toBe(h[2]!.id);
    expect(pr?.after?.id).toBe(h[3]!.id);
    // а строка до курсора — не пропуск этой страницы
    expect(omissionProof({ schema, query: q2 }, gap, { record: cheap, context: [] })).toBeNull();
    // курсор не последней строки прежней страницы, курсор-мусор
    expect(seamErrors(query, p1, { ...q2, after: { ...q2.after!, id: h[0]!.id } }, p2).join()).toMatch(/не последняя строка/);
    expect(queryErrors(schema, { ...query, after: { id: 'x' } as never }).join()).toMatch(/after/);
    expect(queryErrors(schema, { ...query, offset: 2 } as never).join()).toMatch(/offset: лишнее/);
  });
});
