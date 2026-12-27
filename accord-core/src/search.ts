// Поиск: язык запросов, сопоставление записи с запросом, подписанный ответ индексатора. spec: 03 §Поиск
import { canonicalBytes, hashId, HASH_ID_RE, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { recordId, verifyRecord, type RecordId, type SignedRecord } from './record.ts';
import type { FieldSpec, SchemaBody } from './schema.ts';
import { asForkProof, type ForkProof } from './log.ts';

export const MT_INDEXER_SEARCH = 'indexer.search';
export const MT_INDEXER_RESULTS = 'indexer.results';
export const SEARCH_SIG_DOMAIN = 'accord/search/v0\n';
export const SEARCH_LIMIT_DEFAULT = 50;
export const SEARCH_LIMIT_MAX = 200;

type Scalar = string | number | boolean;
export type Filter =
  | { path: string; op: 'eq'; value: Scalar }
  | { path: string; op: 'in'; values: Scalar[] }
  | { path: string; op: 'range'; min?: number | string; max?: number | string; currency?: string }
  /** Ни одно значение не из списка: например, «без орехов» по списку аллергенов. Нет значения — подходит. */
  | { path: string; op: 'none'; values: Scalar[] };

export interface SearchQuery {
  v: 0;
  schema: RecordId;
  type: string;
  filters?: Filter[];
  /** Все слова должны встретиться в полях с search: true. */
  text?: string;
  /**
   * Зона поиска. По умолчанию (on: 'author') у автора должна быть запись с geo-полем (filter: true) в пределах радиуса —
   * сама найденная или другая (например, точка магазина). on: 'record' — место самой найденной записи (событие, факт).
   */
  near?: { lat_e6: number; lon_e6: number; radius_m: number; on?: 'author' | 'record' };
  /** object — по объекту (позиции), variant — по каждому подходящему варианту. */
  group?: 'object' | 'variant';
  /**
   * Порядок выдачи (v0.2): ключи по очереди, затем всегда id записи и номер варианта. Без sort — по расстоянию при near,
   * иначе только по id. Порядок проверяем: ключ каждой строки агент пересчитывает по подписанной записи сам.
   */
  sort?: SortKey[];
  /**
   * Курсор — последняя строка прежней страницы (spec 03 §Порядок выдачи). Страница содержит первые limit совпадений строго
   * после курсора; без курсора — с начала выдачи. Курсор входит в query_hash подписанного ответа, поэтому строку на стыке
   * страниц нельзя выбросить незаметно. Других способов листать (offset) нет.
   */
  after?: PageCursor;
  limit?: number;
}

/** Курсор — строка выдачи без автора и расстояния: ключ порядка, id записи и варианты. */
export type PageCursor = Pick<SearchItem, 'key' | 'id' | 'variants'>;
export const cursorOf = (it: PageCursor): PageCursor => ({ key: it.key, id: it.id, variants: it.variants });

export function isCursor(x: unknown): x is PageCursor {
  if (!isObj(x)) return false;
  return Object.keys(x).every(k => ['key', 'id', 'variants'].includes(k)) && typeof x.id === 'string' && HASH_ID_RE.test(x.id)
    && Array.isArray(x.variants) && x.variants.every(v => Number.isSafeInteger(v) && (v as number) >= 0)
    && Array.isArray(x.key) && x.key.length <= SORT_KEYS_MAX && x.key.every(v => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)));
}

/** Ключ порядка: расстояние (по возрастанию) или поле записи с filter. Для денег — валюта: суммы в другой валюте идут в конец. */
export type SortKey = { by: 'distance' } | { path: string; dir?: 'asc' | 'desc'; currency?: string };
export const SORT_KEYS_MAX = 3;
/** Значение ключа порядка в строке выдачи; null — у записи нет значения (такие идут в конец при любом направлении). */
export type SortValue = number | string | null;
const SORTABLE = ['integer', 'money', 'datetime', 'string', 'enum', 'map-value'];

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isScalar = (x: unknown): x is Scalar => typeof x === 'string' || typeof x === 'boolean' || Number.isSafeInteger(x);

// ---------- пути ----------

interface ResolvedPath { spec: FieldSpec | { type: 'map-value' }; variant: boolean; inner: string[] /* путь внутри варианта */ }

/** Разбирает путь по схеме: проверяет, что поле существует и по нему можно фильтровать. */
export function resolvePath(schema: SchemaBody, type: string, path: string): ResolvedPath | string {
  const rt = schema.record_types[type];
  if (!rt) return `тип ${type} не описан в схеме`;
  const segs = path.split('.');
  let fields: Record<string, FieldSpec> | undefined = rt.fields;
  let cur: FieldSpec | undefined;
  const variantField = rt.variants?.field;
  let variant = false;
  let inner: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (cur?.type === 'map') {
      if (i !== segs.length - 1) return `${path}: после свойства map путь заканчивается`;
      if (!cur.filter) return `${path}: поле не для фильтра`;
      return { spec: { type: 'map-value' }, variant, inner: variant ? [...inner, s] : [] };
    }
    if (!fields || !(s in fields)) return `${path}: нет поля ${s}`;
    cur = fields[s]!;
    if (variant) inner.push(s);
    if (i === 0 && s === variantField) { variant = true; inner = []; }
    while (cur.type === 'array') cur = cur.items!;
    fields = cur.type === 'object' ? cur.fields : undefined;
  }
  if (!cur) return `${path}: пустой путь`;
  if (cur.type === 'map') return `${path}: укажите ключ свойства, например ${path}.<имя>`;
  if (!cur.filter) return `${path}: поле не для фильтра`;
  return { spec: cur, variant, inner };
}

export function queryErrors(schema: SchemaBody, q: unknown): string[] {
  const e: string[] = [];
  if (!isObj(q)) return ['запрос — объект'];
  const allowed = ['v', 'schema', 'type', 'filters', 'text', 'near', 'group', 'sort', 'after', 'limit'];
  for (const k of Object.keys(q)) if (!allowed.includes(k)) e.push(`${k}: лишнее поле`);
  if (q.v !== 0) e.push('v: 0');
  if (typeof q.schema !== 'string' || !HASH_ID_RE.test(q.schema)) e.push('schema: id схемы');
  if (typeof q.type !== 'string' || !schema.record_types[q.type]) { e.push('type: тип записи из схемы'); return e; }
  if (q.filters !== undefined) {
    if (!Array.isArray(q.filters)) e.push('filters: список');
    else q.filters.forEach((f, i) => {
      if (!isObj(f) || typeof f.path !== 'string') { e.push(`filters[${i}]: { path, op, … }`); return; }
      const r = resolvePath(schema, q.type as string, f.path);
      if (typeof r === 'string') { e.push(`filters[${i}]: ${r}`); return; }
      const t = r.spec.type;
      if (f.op === 'eq') { if (!isScalar(f.value)) e.push(`filters[${i}].value: строка, целое или boolean`); if (['money', 'geo'].includes(t)) e.push(`filters[${i}]: для ${t} — только range`); }
      else if (f.op === 'in' || f.op === 'none') { if (!Array.isArray(f.values) || !f.values.length || !f.values.every(isScalar)) e.push(`filters[${i}].values: непустой список`); }
      else if (f.op === 'range') {
        if (!['integer', 'money', 'datetime', 'map-value'].includes(t) || (r.spec as FieldSpec).filter === true && t !== 'map-value') e.push(`filters[${i}]: range недоступен для этого поля`);
        if (f.min === undefined && f.max === undefined) e.push(`filters[${i}]: нужен min или max`);
        if (t === 'money' && typeof f.currency !== 'string') e.push(`filters[${i}].currency: обязательна для денег`);
      } else e.push(`filters[${i}].op: eq | in | range | none`);
    });
  }
  if (q.text !== undefined && (typeof q.text !== 'string' || q.text.length > 500)) e.push('text: строка до 500 символов');
  if (q.near !== undefined) {
    const n = q.near as Record<string, unknown>;
    if (!isObj(n) || !Number.isSafeInteger(n.lat_e6) || !Number.isSafeInteger(n.lon_e6) || !Number.isSafeInteger(n.radius_m) || (n.radius_m as number) <= 0) e.push('near: { lat_e6, lon_e6, radius_m }');
    else if (n.on !== undefined && n.on !== 'author' && n.on !== 'record') e.push("near.on: 'author' | 'record'");
    else if (Object.keys(n).some(k => !['lat_e6', 'lon_e6', 'radius_m', 'on'].includes(k))) e.push('near: лишнее поле');
  }
  if (q.group !== undefined && q.group !== 'object' && q.group !== 'variant') e.push('group: object | variant');
  if (q.sort !== undefined) {
    if (!Array.isArray(q.sort) || q.sort.length === 0 || q.sort.length > SORT_KEYS_MAX) e.push(`sort: от 1 до ${SORT_KEYS_MAX} ключей`);
    else q.sort.forEach((k, i) => {
      if (!isObj(k)) { e.push(`sort[${i}]: { by: "distance" } или { path, dir?, currency? }`); return; }
      if ('by' in k) { if (k.by !== 'distance' || Object.keys(k).length !== 1) e.push(`sort[${i}]: { by: "distance" }`); else if (!q.near) e.push(`sort[${i}]: по расстоянию — только с near`); return; }
      if (Object.keys(k).some(x => !['path', 'dir', 'currency'].includes(x))) e.push(`sort[${i}]: лишнее поле`);
      if (k.dir !== undefined && k.dir !== 'asc' && k.dir !== 'desc') e.push(`sort[${i}].dir: asc | desc`);
      if (typeof k.path !== 'string') { e.push(`sort[${i}].path: строка`); return; }
      const r = resolvePath(schema, q.type as string, k.path);
      if (typeof r === 'string') { e.push(`sort[${i}]: ${r}`); return; }
      if (!SORTABLE.includes(r.spec.type)) e.push(`sort[${i}]: по полю ${r.spec.type} порядка нет`);
      if (r.spec.type === 'money' && typeof k.currency !== 'string') e.push(`sort[${i}].currency: обязательна для денег`);
    });
  }
  if (q.after !== undefined) {
    if (!isCursor(q.after)) e.push('after: { key, id, variants } — последняя строка прежней страницы');
    else if (q.after.key.length !== effectiveSort(q as unknown as SearchQuery).length) e.push('after.key: по числу ключей порядка');
  }
  if (q.limit !== undefined && (!Number.isSafeInteger(q.limit) || (q.limit as number) < 1 || (q.limit as number) > SEARCH_LIMIT_MAX)) e.push(`limit: 1..${SEARCH_LIMIT_MAX}`);
  return e;
}

// ---------- сопоставление ----------

function valuesAt(v: unknown, segs: string[]): unknown[] {
  if (Array.isArray(v)) return v.flatMap(x => valuesAt(x, segs));
  if (segs.length === 0) return [v];
  if (!isObj(v)) return [];
  return valuesAt(v[segs[0]!], segs.slice(1));
}

/** Проходят ли значения по пути фильтр: для none — ни одно не из списка, для остальных — хотя бы одно подходит. */
function passes(f: Filter, xs: unknown[]): boolean {
  if (f.op === 'none') return !xs.some(x => f.values.includes(x as Scalar));
  return xs.some(x => test1(f, x));
}

function test1(f: Exclude<Filter, { op: 'none' }>, x: unknown): boolean {
  if (f.op === 'eq') return x === f.value;
  if (f.op === 'in') return f.values.includes(x as Scalar);
  let n: number;
  if (isObj(x) && 'amount' in x) { if (x.currency !== f.currency) return false; n = x.amount as number; }
  else if (typeof x === 'string') { n = Date.parse(x); if (Number.isNaN(n)) return false; }
  else if (typeof x === 'number') n = x;
  else return false;
  const lim = (b: number | string | undefined) => b === undefined ? undefined : typeof b === 'string' ? Date.parse(b) : b;
  const mn = lim(f.min), mx = lim(f.max);
  return (mn === undefined || n >= mn) && (mx === undefined || n <= mx);
}

function searchableText(fields: Record<string, FieldSpec>, v: unknown, out: string[]): void {
  if (!isObj(v)) return;
  for (const [k, spec] of Object.entries(fields)) {
    const visit = (sp: FieldSpec, x: unknown): void => {
      if (Array.isArray(x)) { x.forEach(y => visit(sp.type === 'array' ? sp.items! : sp, y)); return; }
      if ((sp.type === 'string' || sp.type === 'text') && sp.search && typeof x === 'string') out.push(x.toLowerCase());
      if (sp.type === 'object' && sp.fields) searchableText(sp.fields, x, out);
    };
    visit(spec, v[k]);
  }
}

export interface MatchResult { variants: number[] }

/** Подходит ли запись под запрос (без зоны поиска). null — не подходит. */
export function matchRecord(schema: SchemaBody, q: SearchQuery, r: SignedRecord): MatchResult | null {
  if (r.schema !== q.schema || r.type !== q.type || r.visibility !== 'public') return null;
  const rt = schema.record_types[q.type];
  if (!rt) return null;
  const body = r.body as Record<string, unknown>;
  const plain: Filter[] = [], perVariant: { f: Filter; inner: string[] }[] = [];
  for (const f of q.filters ?? []) {
    const res = resolvePath(schema, q.type, f.path);
    if (typeof res === 'string') return null;
    if (res.variant) perVariant.push({ f, inner: res.inner }); else plain.push(f);
  }
  for (const f of plain) if (!passes(f, valuesAt(body, f.path.split('.')))) return null;
  if (q.text) {
    const hay: string[] = []; searchableText(rt.fields, body, hay);
    const all = hay.join(' ');
    if (!q.text.toLowerCase().split(/\s+/).filter(Boolean).every(w => all.includes(w))) return null;
  }
  const vf = rt.variants?.field;
  const list = vf && Array.isArray(body[vf]) ? body[vf] as unknown[] : [];
  const variants: number[] = [];
  list.forEach((item, i) => { if (perVariant.every(({ f, inner }) => passes(f, valuesAt(item, inner)))) variants.push(i); });
  if (perVariant.length && variants.length === 0) return null;
  return { variants };
}

/** Расстояние в метрах между точками в градусах × 10⁶. */
export function distanceM(a: { lat_e6: number; lon_e6: number }, b: { lat_e6: number; lon_e6: number }): number {
  const R = 6_371_000, rad = (x: number) => x / 1e6 * Math.PI / 180;
  const dLat = rad(b.lat_e6 - a.lat_e6), dLon = rad(b.lon_e6 - a.lon_e6);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat_e6)) * Math.cos(rad(b.lat_e6)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

/** Все geo-точки (поля geo с filter: true) в записях автора. */
export function geoPoints(schema: SchemaBody, records: SignedRecord[]): { lat_e6: number; lon_e6: number }[] {
  const pts: { lat_e6: number; lon_e6: number }[] = [];
  const walk = (fields: Record<string, FieldSpec>, v: unknown) => {
    if (!isObj(v)) return;
    for (const [k, sp] of Object.entries(fields)) {
      const visit = (s: FieldSpec, x: unknown): void => {
        if (Array.isArray(x)) { x.forEach(y => visit(s.type === 'array' ? s.items! : s, y)); return; }
        if (s.type === 'geo' && s.filter && isObj(x)) pts.push(x as { lat_e6: number; lon_e6: number });
        if (s.type === 'object' && s.fields) walk(s.fields, x);
      };
      visit(sp, v[k]);
    }
  };
  for (const r of records) { const rt = schema.record_types[r.type]; if (rt) walk(rt.fields, r.body); }
  return pts;
}

export function authorDistance(schema: SchemaBody, q: SearchQuery, authorRecords: SignedRecord[]): number | null {
  if (!q.near) return null;
  const ds = geoPoints(schema, authorRecords).map(p => distanceM(q.near!, p));
  return ds.length ? Math.min(...ds) : null;
}

/** Расстояние для найденной записи: по месту самой записи (near.on = 'record') или по записям автора. */
export function hitDistance(schema: SchemaBody, q: SearchQuery, rec: SignedRecord, authorRecords: SignedRecord[]): number | null {
  if (!q.near) return null;
  return authorDistance(schema, q, q.near.on === 'record' ? [rec] : authorRecords);
}
/** Проходит ли найденная запись зону поиска. Без зоны — да. */
export const inZone = (q: SearchQuery, d: number | null): boolean => !q.near || (d !== null && d <= q.near.radius_m);

// ---------- подписанный ответ ----------

/** Строка выдачи. key — значения ключей порядка (sort запроса), которые агент пересчитает сам по записи. */
export interface SearchItem { id: RecordId; author: Did; variants: number[]; distance_m: number | null; key: SortValue[] }

// ---------- порядок выдачи (spec: 03 §Порядок выдачи) ----------

/** Ключи порядка запроса: свой sort; без него — по расстоянию при near, иначе ни одного (только id). */
export const effectiveSort = (q: SearchQuery): SortKey[] => q.sort ?? (q.near ? [{ by: 'distance' }] : []);

function sortValue(spec: FieldSpec | { type: 'map-value' }, x: unknown, currency?: string): SortValue {
  if (isObj(x) && 'amount' in x) return spec.type === 'money' && x.currency === currency && Number.isSafeInteger(x.amount) ? x.amount as number : null;
  if (spec.type === 'datetime') { const n = typeof x === 'string' ? Date.parse(x) : NaN; return Number.isNaN(n) ? null : n; }
  if (typeof x === 'number' && Number.isFinite(x)) return x;
  if (typeof x === 'string') return x;
  return null;
}
/** Числа раньше строк, строки — по кодам символов (одинаково везде, без локали). */
const cmpValue = (a: number | string, b: number | string): number =>
  typeof a === typeof b ? (a < b ? -1 : a > b ? 1 : 0) : typeof a === 'number' ? -1 : 1;

/**
 * Ключ порядка строки выдачи по подписанной записи: для каждого ключа sort — наименьшее (asc) или наибольшее (desc)
 * значение поля; для поля варианта — среди вариантов строки.
 */
export function hitSortKey(schema: SchemaBody, q: SearchQuery, rec: SignedRecord, variants: number[], distance_m: number | null): SortValue[] {
  const body = rec.body as Record<string, unknown>;
  const vf = schema.record_types[q.type]?.variants?.field;
  const list = vf && Array.isArray(body[vf]) ? body[vf] as unknown[] : [];
  return effectiveSort(q).map(k => {
    if ('by' in k) return distance_m;
    const res = resolvePath(schema, q.type, k.path);
    if (typeof res === 'string') return null;
    const raw = res.variant ? variants.flatMap(i => valuesAt(list[i], res.inner)) : valuesAt(body, k.path.split('.'));
    const xs = raw.map(x => sortValue(res.spec, x, k.currency)).filter((x): x is number | string => x !== null);
    if (!xs.length) return null;
    return xs.reduce((m, x) => (k.dir === 'desc' ? cmpValue(x, m) > 0 : cmpValue(x, m) < 0) ? x : m);
  });
}

/** Сравнение строк выдачи: ключи sort (null — в конец), затем id записи, затем номер варианта. */
export function compareHits(q: SearchQuery, a: Pick<SearchItem, 'key' | 'id' | 'variants'>, b: Pick<SearchItem, 'key' | 'id' | 'variants'>): number {
  const keys = effectiveSort(q);
  for (let i = 0; i < keys.length; i++) {
    const x = a.key[i] ?? null, y = b.key[i] ?? null;
    if (x === null || y === null) { if (x !== y) return x === null ? 1 : -1; continue; }
    const c = cmpValue(x, y);
    if (c) return 'dir' in keys[i]! && (keys[i] as { dir?: string }).dir === 'desc' ? -c : c;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : (a.variants[0] ?? -1) - (b.variants[0] ?? -1);
}

// ---------- листание (spec: 03 §Порядок выдачи) ----------

const sameRow = (a: PageCursor, b: PageCursor) => JSON.stringify(cursorOf(a)) === JSON.stringify(cursorOf(b));
/** Запрос без курсора и размера страницы — чтобы сравнить, что страницы из одной выдачи. */
const baseHash = (q: SearchQuery) => { const { after: _a, limit: _l, ...b } = q; return queryHash(b as SearchQuery); };

/** Запрос следующей страницы: тот же запрос, курсор — последняя строка этой страницы. null — страниц больше нет. */
export function nextPageQuery(q: SearchQuery, page: SearchResponse): SearchQuery | null {
  const last = page.items.at(-1);
  if (!page.more || !last) return null;
  return { ...q, after: cursorOf(last) };
}

/**
 * Стык двух страниц одной выдачи: тот же запрос, следующая запрошена с курсором — последней строкой прежней, каждый ответ
 * подписан на свой запрос (query_hash), у прежней есть продолжение, первая строка следующей — строго после курсора.
 */
export function seamErrors(prevQ: SearchQuery, prev: SearchResponse, nextQ: SearchQuery, next: SearchResponse): string[] {
  const e: string[] = [];
  if (baseHash(prevQ) !== baseHash(nextQ)) e.push('страницы — от разных запросов');
  if (prev.query_hash !== queryHash(prevQ)) e.push('прежняя страница — не на свой запрос');
  if (next.query_hash !== queryHash(nextQ)) e.push('следующая страница — не на запрос с курсором');
  if (!prev.more) e.push('у прежней страницы нет продолжения');
  const last = prev.items.at(-1);
  if (!nextQ.after) e.push('следующая страница запрошена без курсора (after)');
  else {
    if (!last || !sameRow(nextQ.after, last)) e.push('курсор — не последняя строка прежней страницы');
    const first = next.items[0];
    if (first && compareHits(nextQ, nextQ.after, first) >= 0) e.push('первая строка следующей страницы не после курсора');
  }
  return e;
}

export interface UnsignedSearchResponse {
  v: 0;
  indexer: Did;
  query_hash: HashId;
  at: string;
  /** Всего совпадений с запросом (без учёта курсора). */
  total: number;
  items: SearchItem[];
  /** После последней строки есть ещё совпадения: следующую страницу брать по курсору (nextPageQuery). */
  more: boolean;
  /** Что индексатор знает об авторах (раскрытые при регистрации утверждения паспорта). */
  authors: Record<string, { claims: Record<string, Json>; credential_expires_at: string | null; url: string | null; mirrors?: { did: Did; url: string }[] }>;
}
export interface SearchResponse extends UnsignedSearchResponse { sig: string }

const RESP_FIELDS = ['v', 'indexer', 'query_hash', 'at', 'total', 'items', 'more', 'authors'] as const;

export function searchSigningBytes(r: UnsignedSearchResponse): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of RESP_FIELDS) u[k] = r[k];
  return concat(utf8(SEARCH_SIG_DOMAIN), canonicalBytes(u));
}

export const queryHash = (q: SearchQuery): HashId => hashId(q);

export function signSearchResponse(keys: KeyPair, r: Omit<UnsignedSearchResponse, 'v' | 'indexer'>): SearchResponse {
  const u: UnsignedSearchResponse = { v: 0, indexer: keys.did, ...r };
  return { ...u, sig: toB64u(signBytes(keys, searchSigningBytes(u))) };
}

/** Тело ответа indexer.results: подписанный ответ плюс сами записи (результаты и контекст авторов). */
export interface SearchResultsBody {
  response: SearchResponse; records: SignedRecord[];
  /** Авторы, чьи записи подошли бы под запрос, но их журнал раздвоен: вместо записей — доказательство (02 §Развилка). */
  forks?: ForkProof[];
}

export interface VerifiedHit {
  author: Did;
  record: SignedRecord;
  id: RecordId;
  variants: number[];
  distance_m: number | null;
  /** Остальные записи автора под этой схемой: карточка, точки и т. п. */
  context: SignedRecord[];
  claims: Record<string, Json>;
  /** Адрес узла автора, как его знает индексатор (для прямых запросов: котировки, предложения). */
  url: string | null;
  /** Зеркала журнала автора (spec 13): читать журнал, когда автор не на связи или читателей много. */
  mirrors: { did: Did; url: string }[];
}

/**
 * Проверка ответа агентом: подпись индексатора, тот ли запрос, подписи записей,
 * и что каждая запись действительно подходит под запрос (индексатор не подсунул лишнего).
 */
export function verifySearchResults(body: unknown, expected: { indexer: Did; query: SearchQuery; schema: SchemaBody }): { ok: true; response: SearchResponse; hits: VerifiedHit[]; forks: ForkProof[] } | { ok: false; errors: string[] } {
  const b = body as Partial<SearchResultsBody>;
  if (!isObj(b) || !isObj(b.response) || !Array.isArray(b.records)) return { ok: false, errors: ['ожидается { response, records }'] };
  const r = b.response as SearchResponse;
  let sig: Uint8Array;
  try { sig = fromB64u(r.sig); } catch { return { ok: false, errors: ['sig: base64url'] }; }
  if (r.indexer !== expected.indexer || !isDid(r.indexer) || !verifyBytes(r.indexer, sig, searchSigningBytes(r))) return { ok: false, errors: ['подпись ответа не сходится'] };
  if (r.query_hash !== queryHash(expected.query)) return { ok: false, errors: ['ответ не на этот запрос'] };
  const byId = new Map<RecordId, SignedRecord>();
  const errors: string[] = [];
  for (const rec of b.records as SignedRecord[]) {
    const v = verifyRecord(rec);
    if (!v.ok) { errors.push(`запись: ${v.errors.join('; ')}`); continue; }
    byId.set(v.id, rec);
  }
  const byAuthor = new Map<Did, SignedRecord[]>();
  for (const rec of byId.values()) if (rec.schema === expected.query.schema) {
    const l = byAuthor.get(rec.author) ?? []; l.push(rec); byAuthor.set(rec.author, l);
  }
  const hits: VerifiedHit[] = [];
  for (const it of r.items) {
    const rec = byId.get(it.id);
    if (!rec) { errors.push(`${it.id}: запись не приложена`); continue; }
    if (rec.author !== it.author) { errors.push(`${it.id}: автор не совпадает`); continue; }
    const m = matchRecord(expected.schema, expected.query, rec);
    if (!m) { errors.push(`${it.id}: не подходит под запрос`); continue; }
    if (it.variants.some(i => !m.variants.includes(i))) { errors.push(`${it.id}: варианты не подходят под запрос`); continue; }
    const context = (byAuthor.get(rec.author) ?? []).filter(x => recordId(x) !== it.id && x.type !== expected.query.type);
    if (expected.query.near) {
      const d = hitDistance(expected.schema, expected.query, rec, [rec, ...context]);
      if (!inZone(expected.query, d)) { errors.push(`${it.id}: вне зоны поиска`); continue; }
    }
    const d = expected.query.near ? hitDistance(expected.schema, expected.query, rec, [rec, ...context]) : null;
    if (it.distance_m !== d) { errors.push(`${it.id}: расстояние не сходится с записями автора`); continue; }
    if (!Array.isArray(it.key) || JSON.stringify(it.key) !== JSON.stringify(hitSortKey(expected.schema, expected.query, rec, it.variants, d))) { errors.push(`${it.id}: ключ порядка не сходится с записью`); continue; }
    hits.push({ author: rec.author, record: rec, id: it.id, variants: it.variants, distance_m: it.distance_m, context, claims: r.authors[rec.author]?.claims ?? {}, url: r.authors[rec.author]?.url ?? null, mirrors: r.authors[rec.author]?.mirrors ?? [] });
  }
  if (typeof r.more !== 'boolean') errors.push('more: true | false');
  if (expected.query.after && r.items[0] && compareHits(expected.query, expected.query.after, r.items[0]) >= 0) errors.push('первая строка не после курсора');
  for (let i = 1; i < r.items.length; i++) if (compareHits(expected.query, r.items[i - 1]!, r.items[i]!) >= 0) { errors.push(`строки ${i - 1} и ${i} не по порядку запроса`); break; }
  // доказательства развилки проверяются сами по себе; не доказательство — ошибка ответа
  const forks: ForkProof[] = [];
  for (const x of Array.isArray(b.forks) ? b.forks : []) { const f = asForkProof(x); if (f) forks.push(f); else errors.push('forks: не доказательство развилки'); }
  return errors.length ? { ok: false, errors } : { ok: true, response: r, hits, forks };
}

/**
 * Доказательство пропуска (spec: 03 §Порядок выдачи). Запись подходит под запрос, стоит строго после курсора запроса (без
 * курсора — где угодно с начала) и, если у страницы есть продолжение, до её последней строки, но на странице её нет.
 * Курсор входит в подписанный запрос, поэтому покрыт и стык страниц. Возвращает строки, между которыми она должна стоять,
 * или null. Вместе с квитанцией индексатора о приёме записи до `at` ответа — подписанное доказательство скрытия.
 */
export function omissionProof(expected: { schema: SchemaBody; query: SearchQuery }, response: SearchResponse, candidate: { record: SignedRecord; context: SignedRecord[] }):
  { record: RecordId; variants: number[]; key: SortValue[]; before: SearchItem | null; after: SearchItem | null } | null {
  const q = expected.query, rec = candidate.record;
  const m = matchRecord(expected.schema, q, rec);
  if (!m) return null;
  const d = q.near ? hitDistance(expected.schema, q, rec, [rec, ...candidate.context]) : null;
  if (!inZone(q, d)) return null;
  const id = recordId(rec);
  const rows = q.group === 'variant' && m.variants.length ? m.variants.map(v => [v]) : [m.variants];
  const items = response.items;
  for (const variants of rows) {
    const c = { id, variants, key: hitSortKey(expected.schema, q, rec, variants, d) };
    if (items.some(x => x.id === id && JSON.stringify(x.variants) === JSON.stringify(variants))) continue;
    const last = items[items.length - 1];
    const afterCursor = !q.after || compareHits(q, q.after, c) < 0;
    const beforeLast = !response.more || (last !== undefined && compareHits(q, c, last) < 0);
    if (!afterCursor || !beforeLast) continue;
    const pos = items.findIndex(x => compareHits(q, c, x) < 0);
    return { record: id, variants, key: c.key, before: pos > 0 ? items[pos - 1]! : pos === -1 ? last ?? null : null, after: pos === -1 ? null : items[pos]! };
  }
  return null;
}

// ---------- подписка на запрос ----------

/** Поток: новые записи под запрос — в момент приёма индексатором. Тело открытия — SearchQuery. spec: 03 §Подписка на запрос */
export const MT_INDEXER_QUERY_WATCH = 'indexer.query.watch';
/** Событие потока: запись под запрос и то, что индексатор знает об авторе. Запись подписана автором — агент проверяет её сам. */
export const MT_INDEXER_QUERY_MATCH = 'indexer.query.match';
/** Первое событие потока: подписка принята (запрос проверен), дальше — только новые записи. */
export const MT_INDEXER_QUERY_WATCHING = 'indexer.query.watching';
export interface QueryMatchBody { query_hash: HashId; record: SignedRecord; context: SignedRecord[]; author: { claims: Record<string, Json>; url: string | null; mirrors?: { did: Did; url: string }[] } }

/** Проверка события подписки агентом: подпись записи и что она действительно под запрос (с зоной). */
export function verifyQueryMatch(body: unknown, expected: { query: SearchQuery; schema: SchemaBody }): { ok: true; hit: VerifiedHit } | { ok: false; errors: string[] } {
  const b = body as QueryMatchBody;
  if (!isObj(b) || !isObj(b.record) || !Array.isArray(b.context) || !isObj(b.author)) return { ok: false, errors: ['ожидается { query_hash, record, context, author }'] };
  if (b.query_hash !== queryHash(expected.query)) return { ok: false, errors: ['событие не по этому запросу'] };
  const v = verifyRecord(b.record);
  if (!v.ok) return { ok: false, errors: v.errors };
  const context = b.context.filter(r => verifyRecord(r).ok && r.author === b.record.author && r.schema === expected.query.schema);
  if (!matchRecord(expected.schema, expected.query, b.record)) return { ok: false, errors: ['запись не подходит под запрос'] };
  const d = hitDistance(expected.schema, expected.query, b.record, [b.record, ...context]);
  if (!inZone(expected.query, d)) return { ok: false, errors: ['запись вне зоны'] };
  return { ok: true, hit: { author: b.record.author, record: b.record, id: v.id, variants: [], distance_m: d, context, claims: (b.author.claims ?? {}) as Record<string, Json>, url: typeof b.author.url === 'string' ? b.author.url : null, mirrors: Array.isArray(b.author.mirrors) ? b.author.mirrors : [] } };
}
