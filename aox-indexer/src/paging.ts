// Постраничная выдача с курсором (spec 03 §Порядок выдачи, §Проверка агентом). Следующая страница запрашивается не по
// offset, а «строго после последней строки прежней» (after). Курсор входит в запрос и в query_hash подписанного ответа,
// поэтому индексатор подписывает обязательство: на странице — все совпадения строго после курсора. Строка, пропущенная на
// стыке страниц, становится доказуемой: она подходит под запрос, стоит после курсора и до последней строки страницы.
import {
  compareHits, queryHash, omissionProof, matchRecord, hitDistance, inZone, hitSortKey, recordId,
  type SearchQuery, type SearchResponse, type SearchItem, type SchemaBody, type SignedRecord, type RecordId, type SortValue,
} from 'aox-core';

/** Курсор — последняя строка прежней страницы: ключ порядка, id записи и варианты. */
export type PageCursor = Pick<SearchItem, 'key' | 'id' | 'variants'>;
/** Запрос поиска с курсором. */
export type PagedQuery = SearchQuery & { after?: PageCursor };

export const cursorOf = (it: PageCursor): PageCursor => ({ key: it.key, id: it.id, variants: it.variants });
const same = (a: PageCursor, b: PageCursor) => JSON.stringify(cursorOf(a)) === JSON.stringify(cursorOf(b));

export function isCursor(x: unknown): x is PageCursor {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const c = x as Record<string, unknown>;
  return Object.keys(c).every(k => ['key', 'id', 'variants'].includes(k)) && typeof c.id === 'string'
    && Array.isArray(c.variants) && c.variants.every(v => Number.isSafeInteger(v))
    && Array.isArray(c.key) && c.key.every(v => v === null || typeof v === 'string' || typeof v === 'number');
}

/** Запрос следующей страницы: тот же запрос, курсор — последняя строка этой страницы. null — страниц больше нет. */
export function nextPageQuery(q: PagedQuery, page: SearchResponse): PagedQuery | null {
  const last = page.items.at(-1);
  if (page.next_offset === null || !last) return null;
  const { offset: _o, after: _a, ...base } = q;
  return { ...base, after: cursorOf(last) };
}

/** Запрос без курсора и положения — чтобы сравнить, что страницы одной выдачи. */
const baseOf = (q: PagedQuery) => { const { offset: _o, after: _a, limit: _l, ...b } = q; return queryHash(b as SearchQuery); };

/**
 * Стык двух страниц одной выдачи: следующая запрошена с курсором — последней строкой прежней, ответ подписан на этот
 * запрос (query_hash), начинается с начала (offset 0), и его первая строка строго после курсора.
 */
export function seamErrors(prevQ: PagedQuery, prev: SearchResponse, nextQ: PagedQuery, next: SearchResponse): string[] {
  const e: string[] = [];
  if (baseOf(prevQ) !== baseOf(nextQ)) e.push('страницы — от разных запросов');
  if (prev.query_hash !== queryHash(prevQ)) e.push('прежняя страница — не на свой запрос');
  if (next.query_hash !== queryHash(nextQ)) e.push('следующая страница — не на запрос с курсором');
  if (prev.next_offset === null) e.push('у прежней страницы нет продолжения');
  const last = prev.items.at(-1);
  if (!nextQ.after) e.push('следующая страница запрошена без курсора (after)');
  else {
    if (!last || !same(nextQ.after, last)) e.push('курсор — не последняя строка прежней страницы');
    if (next.offset !== 0) e.push('страница с курсором начинается с offset 0');
    const first = next.items[0];
    if (first && compareHits(nextQ, nextQ.after, first) >= 0) e.push('первая строка следующей страницы не после курсора');
  }
  return e;
}

/**
 * Доказательство пропуска для страницы с курсором: запись подходит под запрос, стоит строго после курсора и (если страница
 * не последняя) до её последней строки, а на странице её нет. Без курсора — то же, что omissionProof ядра.
 * Вместе с квитанцией индексатора о приёме записи до `at` ответа — подписанное доказательство скрытия на стыке.
 */
export function cursorOmissionProof(expected: { schema: SchemaBody; query: PagedQuery }, response: SearchResponse, candidate: { record: SignedRecord; context: SignedRecord[] }):
  { record: RecordId; variants: number[]; key: SortValue[]; cursor: PageCursor | null; before: SearchItem | null; after: SearchItem | null } | null {
  const q = expected.query, after = q.after;
  if (!after) { const p = omissionProof(expected, response, candidate); return p ? { ...p, cursor: null } : null; }
  const rec = candidate.record;
  const m = matchRecord(expected.schema, q, rec);
  if (!m) return null;
  const d = q.near ? hitDistance(expected.schema, q, rec, [rec, ...candidate.context]) : null;
  if (!inZone(q, d)) return null;
  const id = recordId(rec);
  const rows = q.group === 'variant' && m.variants.length ? m.variants.map(v => [v]) : [m.variants];
  const items = response.items, first = items[0], last = items.at(-1);
  for (const variants of rows) {
    const c = { id, variants, key: hitSortKey(expected.schema, q, rec, variants, d) };
    if (items.some(x => x.id === id && JSON.stringify(x.variants) === JSON.stringify(variants))) continue;
    const lower = response.offset === 0 ? compareHits(q, after, c) < 0 : first !== undefined && compareHits(q, first, c) < 0;
    const upper = response.next_offset === null || (last !== undefined && compareHits(q, c, last) < 0);
    if (!lower || !upper) continue;
    const pos = items.findIndex(x => compareHits(q, c, x) < 0);
    return { record: id, variants, key: c.key, cursor: cursorOf(after), before: pos > 0 ? items[pos - 1]! : pos === -1 ? last ?? null : null, after: pos === -1 ? null : items[pos]! };
  }
  return null;
}
