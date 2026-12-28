// Search: the query language, matching a record against a query, the indexer's signed response. spec: 03 §Search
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
  /** No value is from the list: for example, "without nuts" by the list of allergens. No value — it matches. */
  | { path: string; op: 'none'; values: Scalar[] };

export interface SearchQuery {
  v: 0;
  schema: RecordId;
  type: string;
  filters?: Filter[];
  /** All words must occur in fields with search: true. */
  text?: string;
  /**
   * Search area. By default (on: 'author') the author must have a record with a geo field (filter: true) within the
   * radius — the found one or another (for example, a shop location). on: 'record' — the place of the found record
   * itself (an event, a fact).
   */
  near?: { lat_e6: number; lon_e6: number; radius_m: number; on?: 'author' | 'record' };
  /** object — by object (listing), variant — by each matching variant. */
  group?: 'object' | 'variant';
  /**
   * Result order (v0.2): the keys in turn, then always the record id and the variant number. Without sort — by distance
   * when near is set, otherwise only by id. The order is verifiable: the agent recomputes the key of each row from the
   * signed record itself.
   */
  sort?: SortKey[];
  /**
   * The cursor is the last row of the previous page (spec 03 §Result order). A page contains the first limit matches
   * strictly after the cursor; without a cursor — from the start of the results. The cursor is part of query_hash of
   * the signed response, so a row at a page boundary cannot be dropped unnoticed. There is no other way to page (no
   * offset).
   */
  after?: PageCursor;
  limit?: number;
}

/** Cursor — a result row without the author and the distance: sort key, record id and variants. */
export type PageCursor = Pick<SearchItem, 'key' | 'id' | 'variants'>;
export const cursorOf = (it: PageCursor): PageCursor => ({ key: it.key, id: it.id, variants: it.variants });

export function isCursor(x: unknown): x is PageCursor {
  if (!isObj(x)) return false;
  return Object.keys(x).every(k => ['key', 'id', 'variants'].includes(k)) && typeof x.id === 'string' && HASH_ID_RE.test(x.id)
    && Array.isArray(x.variants) && x.variants.every(v => Number.isSafeInteger(v) && (v as number) >= 0)
    && Array.isArray(x.key) && x.key.length <= SORT_KEYS_MAX && x.key.every(v => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)));
}

/** Sort key: distance (ascending) or a record field with filter. For money — a currency: amounts in another currency go last. */
export type SortKey = { by: 'distance' } | { path: string; dir?: 'asc' | 'desc'; currency?: string };
export const SORT_KEYS_MAX = 3;
/** Value of a sort key in a result row; null — the record has no value (such rows go last in any direction). */
export type SortValue = number | string | null;
const SORTABLE = ['integer', 'money', 'datetime', 'string', 'enum', 'map-value'];

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isScalar = (x: unknown): x is Scalar => typeof x === 'string' || typeof x === 'boolean' || Number.isSafeInteger(x);

// ---------- paths ----------

interface ResolvedPath { spec: FieldSpec | { type: 'map-value' }; variant: boolean; inner: string[] /* path inside the variant */ }

/** Parses a path against the schema: checks that the field exists and can be filtered on. */
export function resolvePath(schema: SchemaBody, type: string, path: string): ResolvedPath | string {
  const rt = schema.record_types[type];
  if (!rt) return `type ${type} is not described in the schema`;
  const segs = path.split('.');
  let fields: Record<string, FieldSpec> | undefined = rt.fields;
  let cur: FieldSpec | undefined;
  const variantField = rt.variants?.field;
  let variant = false;
  let inner: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (cur?.type === 'map') {
      if (i !== segs.length - 1) return `${path}: the path ends after a map property`;
      if (!cur.filter) return `${path}: the field is not for filtering`;
      return { spec: { type: 'map-value' }, variant, inner: variant ? [...inner, s] : [] };
    }
    if (!fields || !(s in fields)) return `${path}: no field ${s}`;
    cur = fields[s]!;
    if (variant) inner.push(s);
    if (i === 0 && s === variantField) { variant = true; inner = []; }
    while (cur.type === 'array') cur = cur.items!;
    fields = cur.type === 'object' ? cur.fields : undefined;
  }
  if (!cur) return `${path}: empty path`;
  if (cur.type === 'map') return `${path}: specify the property key, for example ${path}.<name>`;
  if (!cur.filter) return `${path}: the field is not for filtering`;
  return { spec: cur, variant, inner };
}

export function queryErrors(schema: SchemaBody, q: unknown): string[] {
  const e: string[] = [];
  if (!isObj(q)) return ['the query must be an object'];
  const allowed = ['v', 'schema', 'type', 'filters', 'text', 'near', 'group', 'sort', 'after', 'limit'];
  for (const k of Object.keys(q)) if (!allowed.includes(k)) e.push(`${k}: extra field`);
  if (q.v !== 0) e.push('v: 0');
  if (typeof q.schema !== 'string' || !HASH_ID_RE.test(q.schema)) e.push('schema: a schema id');
  if (typeof q.type !== 'string' || !schema.record_types[q.type]) { e.push('type: a record type from the schema'); return e; }
  if (q.filters !== undefined) {
    if (!Array.isArray(q.filters)) e.push('filters: a list');
    else q.filters.forEach((f, i) => {
      if (!isObj(f) || typeof f.path !== 'string') { e.push(`filters[${i}]: { path, op, … }`); return; }
      const r = resolvePath(schema, q.type as string, f.path);
      if (typeof r === 'string') { e.push(`filters[${i}]: ${r}`); return; }
      const t = r.spec.type;
      if (f.op === 'eq') { if (!isScalar(f.value)) e.push(`filters[${i}].value: a string, an integer or a boolean`); if (['money', 'geo'].includes(t)) e.push(`filters[${i}]: for ${t} — only range`); }
      else if (f.op === 'in' || f.op === 'none') { if (!Array.isArray(f.values) || !f.values.length || !f.values.every(isScalar)) e.push(`filters[${i}].values: a non-empty list`); }
      else if (f.op === 'range') {
        if (!['integer', 'money', 'datetime', 'map-value'].includes(t) || (r.spec as FieldSpec).filter === true && t !== 'map-value') e.push(`filters[${i}]: range is not available for this field`);
        if (f.min === undefined && f.max === undefined) e.push(`filters[${i}]: min or max is required`);
        if (t === 'money' && typeof f.currency !== 'string') e.push(`filters[${i}].currency: required for money`);
      } else e.push(`filters[${i}].op: eq | in | range | none`);
    });
  }
  if (q.text !== undefined && (typeof q.text !== 'string' || q.text.length > 500)) e.push('text: a string of up to 500 characters');
  if (q.near !== undefined) {
    const n = q.near as Record<string, unknown>;
    if (!isObj(n) || !Number.isSafeInteger(n.lat_e6) || !Number.isSafeInteger(n.lon_e6) || !Number.isSafeInteger(n.radius_m) || (n.radius_m as number) <= 0) e.push('near: { lat_e6, lon_e6, radius_m }');
    else if (n.on !== undefined && n.on !== 'author' && n.on !== 'record') e.push("near.on: 'author' | 'record'");
    else if (Object.keys(n).some(k => !['lat_e6', 'lon_e6', 'radius_m', 'on'].includes(k))) e.push('near: extra field');
  }
  if (q.group !== undefined && q.group !== 'object' && q.group !== 'variant') e.push('group: object | variant');
  if (q.sort !== undefined) {
    if (!Array.isArray(q.sort) || q.sort.length === 0 || q.sort.length > SORT_KEYS_MAX) e.push(`sort: from 1 to ${SORT_KEYS_MAX} keys`);
    else q.sort.forEach((k, i) => {
      if (!isObj(k)) { e.push(`sort[${i}]: { by: "distance" } or { path, dir?, currency? }`); return; }
      if ('by' in k) { if (k.by !== 'distance' || Object.keys(k).length !== 1) e.push(`sort[${i}]: { by: "distance" }`); else if (!q.near) e.push(`sort[${i}]: by distance — only with near`); return; }
      if (Object.keys(k).some(x => !['path', 'dir', 'currency'].includes(x))) e.push(`sort[${i}]: extra field`);
      if (k.dir !== undefined && k.dir !== 'asc' && k.dir !== 'desc') e.push(`sort[${i}].dir: asc | desc`);
      if (typeof k.path !== 'string') { e.push(`sort[${i}].path: a string`); return; }
      const r = resolvePath(schema, q.type as string, k.path);
      if (typeof r === 'string') { e.push(`sort[${i}]: ${r}`); return; }
      if (!SORTABLE.includes(r.spec.type)) e.push(`sort[${i}]: a field of type ${r.spec.type} has no order`);
      if (r.spec.type === 'money' && typeof k.currency !== 'string') e.push(`sort[${i}].currency: required for money`);
    });
  }
  if (q.after !== undefined) {
    if (!isCursor(q.after)) e.push('after: { key, id, variants } — the last row of the previous page');
    else if (q.after.key.length !== effectiveSort(q as unknown as SearchQuery).length) e.push('after.key: must have as many values as there are sort keys');
  }
  if (q.limit !== undefined && (!Number.isSafeInteger(q.limit) || (q.limit as number) < 1 || (q.limit as number) > SEARCH_LIMIT_MAX)) e.push(`limit: 1..${SEARCH_LIMIT_MAX}`);
  return e;
}

// ---------- matching ----------

export function valuesAt(v: unknown, segs: string[]): unknown[] {
  if (Array.isArray(v)) return v.flatMap(x => valuesAt(x, segs));
  if (segs.length === 0) return [v];
  if (!isObj(v)) return [];
  return valuesAt(v[segs[0]!], segs.slice(1));
}

/** Whether the values at a path pass the filter: for none — no value is from the list, for the others — at least one fits. */
export function passes(f: Filter, xs: unknown[]): boolean {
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

/** Whether a record matches the query (without the search area). null — it does not. */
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

/** Distance in meters between points in degrees × 10⁶. */
export function distanceM(a: { lat_e6: number; lon_e6: number }, b: { lat_e6: number; lon_e6: number }): number {
  const R = 6_371_000, rad = (x: number) => x / 1e6 * Math.PI / 180;
  const dLat = rad(b.lat_e6 - a.lat_e6), dLon = rad(b.lon_e6 - a.lon_e6);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat_e6)) * Math.cos(rad(b.lat_e6)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

/** All geo points (geo fields with filter: true) in the author's records. */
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

/** Distance for a found record: by the place of the record itself (near.on = 'record') or by the author's records. */
export function hitDistance(schema: SchemaBody, q: SearchQuery, rec: SignedRecord, authorRecords: SignedRecord[]): number | null {
  if (!q.near) return null;
  return authorDistance(schema, q, q.near.on === 'record' ? [rec] : authorRecords);
}
/** Whether a found record passes the search area. Without an area — yes. */
export const inZone = (q: SearchQuery, d: number | null): boolean => !q.near || (d !== null && d <= q.near.radius_m);

// ---------- signed response ----------

/** A result row. key — values of the sort keys (the query's sort), which the agent recomputes from the record itself. */
export interface SearchItem { id: RecordId; author: Did; variants: number[]; distance_m: number | null; key: SortValue[] }

// ---------- result order (spec: 03 §Result order) ----------

/** Sort keys of a query: its own sort; without it — by distance when near is set, otherwise none (id only). */
export const effectiveSort = (q: SearchQuery): SortKey[] => q.sort ?? (q.near ? [{ by: 'distance' }] : []);

function sortValue(spec: FieldSpec | { type: 'map-value' }, x: unknown, currency?: string): SortValue {
  if (isObj(x) && 'amount' in x) return spec.type === 'money' && x.currency === currency && Number.isSafeInteger(x.amount) ? x.amount as number : null;
  if (spec.type === 'datetime') { const n = typeof x === 'string' ? Date.parse(x) : NaN; return Number.isNaN(n) ? null : n; }
  if (typeof x === 'number' && Number.isFinite(x)) return x;
  if (typeof x === 'string') return x;
  return null;
}
/** Numbers before strings, strings by character codes (the same everywhere, without locale). */
const cmpValue = (a: number | string, b: number | string): number =>
  typeof a === typeof b ? (a < b ? -1 : a > b ? 1 : 0) : typeof a === 'number' ? -1 : 1;

/**
 * Sort key of a result row from the signed record: for each sort key — the smallest (asc) or largest (desc)
 * value of the field; for a variant field — among the row's variants.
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

/** Comparison of result rows: sort keys (null goes last), then record id, then variant number. */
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

// ---------- paging (spec: 03 §Result order) ----------

const sameRow = (a: PageCursor, b: PageCursor) => JSON.stringify(cursorOf(a)) === JSON.stringify(cursorOf(b));
/** The query without the cursor and the page size — to compare that pages belong to the same results. */
const baseHash = (q: SearchQuery) => { const { after: _a, limit: _l, ...b } = q; return queryHash(b as SearchQuery); };

/** Query for the next page: the same query, the cursor is the last row of this page. null — there are no more pages. */
export function nextPageQuery(q: SearchQuery, page: SearchResponse): SearchQuery | null {
  const last = page.items.at(-1);
  if (!page.more || !last) return null;
  return { ...q, after: cursorOf(last) };
}

/**
 * Boundary of two pages of the same results: the same query, the next page is requested with a cursor — the last row of
 * the previous one, each response is signed for its own query (query_hash), the previous page has a continuation, the
 * first row of the next one is strictly after the cursor.
 */
export function seamErrors(prevQ: SearchQuery, prev: SearchResponse, nextQ: SearchQuery, next: SearchResponse): string[] {
  const e: string[] = [];
  if (baseHash(prevQ) !== baseHash(nextQ)) e.push('the pages are from different queries');
  if (prev.query_hash !== queryHash(prevQ)) e.push('the previous page is not for its own query');
  if (next.query_hash !== queryHash(nextQ)) e.push('the next page is not for the query with the cursor');
  if (!prev.more) e.push('the previous page has no continuation');
  const last = prev.items.at(-1);
  if (!nextQ.after) e.push('the next page was requested without a cursor (after)');
  else {
    if (!last || !sameRow(nextQ.after, last)) e.push('the cursor is not the last row of the previous page');
    const first = next.items[0];
    if (first && compareHits(nextQ, nextQ.after, first) >= 0) e.push('the first row of the next page is not after the cursor');
  }
  return e;
}

export interface UnsignedSearchResponse {
  v: 0;
  indexer: Did;
  query_hash: HashId;
  at: string;
  /** Total matches for the query (regardless of the cursor). */
  total: number;
  items: SearchItem[];
  /** There are more matches after the last row: get the next page by the cursor (nextPageQuery). */
  more: boolean;
  /** What the indexer knows about the authors (passport claims disclosed at registration). */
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

/** Body of an indexer.results response: the signed response plus the records themselves (results and author context). */
export interface SearchResultsBody {
  response: SearchResponse; records: SignedRecord[];
  /** Authors whose records would match the query but whose journal has forked: a proof instead of the records (02 §Fork). */
  forks?: ForkProof[];
}

export interface VerifiedHit {
  author: Did;
  record: SignedRecord;
  id: RecordId;
  variants: number[];
  distance_m: number | null;
  /** The author's other records under this schema: profile, locations etc. */
  context: SignedRecord[];
  claims: Record<string, Json>;
  /** Address of the author's node as known to the indexer (for direct requests: quotes, offers). */
  url: string | null;
  /** Mirrors of the author's journal (spec 13): to read the journal when the author is offline or there are many readers. */
  mirrors: { did: Did; url: string }[];
}

/**
 * Verification of a response by the agent: the indexer's signature, whether it is for this query, signatures of the
 * records, and that each record really matches the query (the indexer has not slipped in anything extra).
 */
export function verifySearchResults(body: unknown, expected: { indexer: Did; query: SearchQuery; schema: SchemaBody }): { ok: true; response: SearchResponse; hits: VerifiedHit[]; forks: ForkProof[] } | { ok: false; errors: string[] } {
  const b = body as Partial<SearchResultsBody>;
  if (!isObj(b) || !isObj(b.response) || !Array.isArray(b.records)) return { ok: false, errors: ['expected { response, records }'] };
  const r = b.response as SearchResponse;
  let sig: Uint8Array;
  try { sig = fromB64u(r.sig); } catch { return { ok: false, errors: ['sig: base64url'] }; }
  if (r.indexer !== expected.indexer || !isDid(r.indexer) || !verifyBytes(r.indexer, sig, searchSigningBytes(r), { live: true })) return { ok: false, errors: ['the response signature does not match'] };
  if (r.query_hash !== queryHash(expected.query)) return { ok: false, errors: ['the response is not for this query'] };
  const byId = new Map<RecordId, SignedRecord>();
  const errors: string[] = [];
  for (const rec of b.records as SignedRecord[]) {
    const v = verifyRecord(rec);
    if (!v.ok) { errors.push(`record: ${v.errors.join('; ')}`); continue; }
    byId.set(v.id, rec);
  }
  const byAuthor = new Map<Did, SignedRecord[]>();
  for (const rec of byId.values()) if (rec.schema === expected.query.schema) {
    const l = byAuthor.get(rec.author) ?? []; l.push(rec); byAuthor.set(rec.author, l);
  }
  const hits: VerifiedHit[] = [];
  for (const it of r.items) {
    const rec = byId.get(it.id);
    if (!rec) { errors.push(`${it.id}: the record is not attached`); continue; }
    if (rec.author !== it.author) { errors.push(`${it.id}: the author does not match`); continue; }
    const m = matchRecord(expected.schema, expected.query, rec);
    if (!m) { errors.push(`${it.id}: does not match the query`); continue; }
    if (it.variants.some(i => !m.variants.includes(i))) { errors.push(`${it.id}: the variants do not match the query`); continue; }
    const context = (byAuthor.get(rec.author) ?? []).filter(x => recordId(x) !== it.id && x.type !== expected.query.type);
    if (expected.query.near) {
      const d = hitDistance(expected.schema, expected.query, rec, [rec, ...context]);
      if (!inZone(expected.query, d)) { errors.push(`${it.id}: outside the search area`); continue; }
    }
    const d = expected.query.near ? hitDistance(expected.schema, expected.query, rec, [rec, ...context]) : null;
    if (it.distance_m !== d) { errors.push(`${it.id}: the distance does not match the records of the author`); continue; }
    if (!Array.isArray(it.key) || JSON.stringify(it.key) !== JSON.stringify(hitSortKey(expected.schema, expected.query, rec, it.variants, d))) { errors.push(`${it.id}: the sort key does not match the record`); continue; }
    hits.push({ author: rec.author, record: rec, id: it.id, variants: it.variants, distance_m: it.distance_m, context, claims: r.authors[rec.author]?.claims ?? {}, url: r.authors[rec.author]?.url ?? null, mirrors: r.authors[rec.author]?.mirrors ?? [] });
  }
  if (typeof r.more !== 'boolean') errors.push('more: true | false');
  if (expected.query.after && r.items[0] && compareHits(expected.query, expected.query.after, r.items[0]) >= 0) errors.push('the first row is not after the cursor');
  for (let i = 1; i < r.items.length; i++) if (compareHits(expected.query, r.items[i - 1]!, r.items[i]!) >= 0) { errors.push(`rows ${i - 1} and ${i} are not in query order`); break; }
  // proofs of a fork are verified on their own; not a proof — an error in the response
  const forks: ForkProof[] = [];
  for (const x of Array.isArray(b.forks) ? b.forks : []) { const f = asForkProof(x); if (f) forks.push(f); else errors.push('forks: not a proof of a fork'); }
  return errors.length ? { ok: false, errors } : { ok: true, response: r, hits, forks };
}

/**
 * Omission proof (spec: 03 §Result order). The record matches the query, stands strictly after the query's cursor
 * (without a cursor — anywhere from the start) and, if the page has a continuation, before its last row, but it is not
 * on the page. The cursor is part of the signed query, so the page boundary is covered too. Returns the rows between
 * which it should stand, or null. Together with the indexer's receipt for accepting the record before the response's
 * `at` — a signed proof of concealment.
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

// ---------- query subscription ----------

/** Stream: new records matching a query — at the moment the indexer accepts them. The opening body is a SearchQuery. spec: 03 §Query subscription */
export const MT_INDEXER_QUERY_WATCH = 'indexer.query.watch';
/** Stream event: a record matching the query and what the indexer knows about the author. The record is signed by the author — the agent verifies it itself. */
export const MT_INDEXER_QUERY_MATCH = 'indexer.query.match';
/** First event of the stream: the subscription is accepted (the query is checked), after that — only new records. */
export const MT_INDEXER_QUERY_WATCHING = 'indexer.query.watching';
export interface QueryMatchBody { query_hash: HashId; record: SignedRecord; context: SignedRecord[]; author: { claims: Record<string, Json>; url: string | null; mirrors?: { did: Did; url: string }[] } }

/** Verification of a subscription event by the agent: the record's signature and that it really matches the query (with the area). */
export function verifyQueryMatch(body: unknown, expected: { query: SearchQuery; schema: SchemaBody }): { ok: true; hit: VerifiedHit } | { ok: false; errors: string[] } {
  const b = body as QueryMatchBody;
  if (!isObj(b) || !isObj(b.record) || !Array.isArray(b.context) || !isObj(b.author)) return { ok: false, errors: ['expected { query_hash, record, context, author }'] };
  if (b.query_hash !== queryHash(expected.query)) return { ok: false, errors: ['the event is not for this query'] };
  const v = verifyRecord(b.record);
  if (!v.ok) return { ok: false, errors: v.errors };
  const context = b.context.filter(r => verifyRecord(r).ok && r.author === b.record.author && r.schema === expected.query.schema);
  if (!matchRecord(expected.schema, expected.query, b.record)) return { ok: false, errors: ['the record does not match the query'] };
  const d = hitDistance(expected.schema, expected.query, b.record, [b.record, ...context]);
  if (!inZone(expected.query, d)) return { ok: false, errors: ['the record is outside the area'] };
  return { ok: true, hit: { author: b.record.author, record: b.record, id: v.id, variants: [], distance_m: d, context, claims: (b.author.claims ?? {}) as Record<string, Json>, url: typeof b.author.url === 'string' ? b.author.url : null, mirrors: Array.isArray(b.author.mirrors) ? b.author.mirrors : [] } };
}
