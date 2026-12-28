// Meta-schema: the language in which an indexer describes the data it accepts. spec: 03 §Indexer schemas
import { isDid } from './identity.ts';
import { HASH_ID_RE, hashId, type HashId, type Json } from './canonical.ts';

/**
 * Record type in the indexer's journal that publishes a schema.
 * The schema identifier is the hash of its body (schemaId), so the same schema at different
 * indexers has one id, and a participant publishes data for it once.
 */
export const RT_SCHEMA = 'accord.schema';
export const SCHEMA_VERSION = 0;

export type FieldType =
  | 'string' | 'text' | 'integer' | 'boolean' | 'enum' | 'datetime' | 'did' | 'ref' | 'url'
  | 'money' | 'geo' | 'object' | 'array' | 'map';

export interface FieldSpec {
  type: FieldType;
  required?: boolean;
  /** The field can be filtered on: true — by equality, 'range' — by a range. */
  filter?: boolean | 'range';
  /** The field takes part in text search. */
  search?: boolean;
  values?: string[];                     // enum
  items?: FieldSpec;                     // array
  fields?: Record<string, FieldSpec>;    // object
  min?: number; max?: number;            // integer; for strings and arrays — the length
  unit?: string;                         // for reference: g, ml, pcs…
  description?: string;
}

/** Description of an attribute in a category set. The value in a record is a string, an integer, a boolean or a list of strings (set). */
export interface AttrSpec {
  type: 'string' | 'integer' | 'boolean' | 'enum' | 'date' | 'set';
  required?: boolean;
  values?: string[];                     // enum, set
  min?: number; max?: number;            // integer; for strings — the length
  unit?: string;                         // g, mm, ml, months, W…
  /** The attribute is a variant axis (size, color, volume): it distinguishes variants of one listing. */
  axis?: boolean;
  filter?: boolean | 'range';
  description?: string;
}

/** Attribute set of a category: for the whole listing and for each variant. */
export interface AttributeSet {
  description?: string;
  listing?: Record<string, AttrSpec>;
  variant?: Record<string, AttrSpec>;
  /** Only described attributes: undescribed ones are an error. By default others are allowed too. */
  strict?: boolean;
}

/**
 * Attributes by category: the value of the by field (for example, category) selects the sets. Categories
 * are hierarchical through a dot: for "apparel.shoes" the sets "apparel" and "apparel.shoes" apply
 * (the more specific one extends and overrides the general one).
 */
export interface AttributeSets {
  by: string;
  /** Map field of the listing where its attributes are written (for example, specs). */
  listing_field?: string;
  sets: Record<string, AttributeSet>;
}

export interface RecordTypeSpec {
  fields: Record<string, FieldSpec>;
  /**
   * Object key: the field by which new records replace old ones (for example, a SKU).
   * The author's latest record by seq with the same type and key applies.
   */
  key?: string;
  /** Variant axes: which keys inside variants distinguish them from each other. */
  variants?: { field: string; attributes: string; axes: string[] };
  /** Attributes by category — checked when a record is accepted. */
  attribute_sets?: AttributeSets;
  description?: string;
}

export interface SchemaBody {
  v: 0;
  name: string;
  version: string;
  record_types: Record<string, RecordTypeSpec>;
  /** Indexer's terms: free form. */
  terms?: Json;
  description?: string;
}

const TYPES: FieldType[] = ['string', 'text', 'integer', 'boolean', 'enum', 'datetime', 'did', 'ref', 'url', 'money', 'geo', 'object', 'array', 'map'];
const TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const NAME_RE = /^[a-z_][a-z0-9_]*$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const CUR_RE = /^[A-Z]{3}$/;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// ---------- checking the schema itself ----------

const ATTR_TYPES = ['string', 'integer', 'boolean', 'enum', 'date', 'set'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function attrSpecErrors(a: unknown, path: string, out: string[]): void {
  if (!isObj(a)) { out.push(`${path}: the attribute description must be an object`); return; }
  const allowed = new Set(['type', 'required', 'values', 'min', 'max', 'unit', 'axis', 'filter', 'description']);
  for (const k of Object.keys(a)) if (!allowed.has(k)) out.push(`${path}.${k}: unknown key`);
  if (!ATTR_TYPES.includes(a.type as string)) { out.push(`${path}.type: one of ${ATTR_TYPES.join(', ')}`); return; }
  if ((a.type === 'enum' || a.type === 'set') && (!Array.isArray(a.values) || !a.values.length || !a.values.every(v => typeof v === 'string'))) out.push(`${path}.values: a non-empty list of strings`);
  if (a.filter === 'range' && a.type !== 'integer' && a.type !== 'date') out.push(`${path}.filter: "range" .filter: "range" is only for integer and date`);
  for (const k of ['min', 'max'] as const) if (a[k] !== undefined && !Number.isSafeInteger(a[k])) out.push(`${path}.${k}: an integer`);
}

function attributeSetsErrors(as: unknown, spec: Record<string, unknown>, p: string, out: string[]): void {
  if (!isObj(as) || typeof as.by !== 'string' || !isObj(as.sets)) { out.push(`${p}: { by, listing_field?, sets }`); return; }
  const fields = spec.fields as Record<string, FieldSpec>;
  if (!fields[as.by] || !['string', 'enum'].includes(fields[as.by]!.type)) out.push(`${p}.by: must point to a string or enum field`);
  if (as.listing_field !== undefined && fields[as.listing_field as string]?.type !== 'map') out.push(`${p}.listing_field: must point to a map field`);
  const axes = (spec.variants as { axes?: string[] } | undefined)?.axes ?? [];
  for (const [cat, set] of Object.entries(as.sets)) {
    const sp = `${p}.sets.${cat}`;
    if (!/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(cat)) out.push(`${sp}: category a.b.c`);
    if (!isObj(set)) { out.push(`${sp}: an object`); continue; }
    if (set.listing !== undefined && as.listing_field === undefined) out.push(`${sp}.listing: the schema has no listing_field`);
    if (set.variant !== undefined && !spec.variants) out.push(`${sp}.variant: the record type has no variants`);
    for (const level of ['listing', 'variant'] as const) {
      const attrs = set[level];
      if (attrs === undefined) continue;
      if (!isObj(attrs)) { out.push(`${sp}.${level}: an object`); continue; }
      for (const [n, a] of Object.entries(attrs)) {
        if (!NAME_RE.test(n)) out.push(`${sp}.${level}.${n}: name [a-z_][a-z0-9_]*`);
        attrSpecErrors(a, `${sp}.${level}.${n}`, out);
        if (isObj(a) && a.axis && (level !== 'variant' || !axes.includes(n))) out.push(`${sp}.${level}.${n}: an axis can only be a variant attribute from variants.axes`);
      }
    }
  }
}

function fieldSpecErrors(f: unknown, path: string, out: string[]): void {
  if (!isObj(f)) { out.push(`${path}: the field description must be an object`); return; }
  const allowed = new Set(['type', 'required', 'filter', 'search', 'values', 'items', 'fields', 'min', 'max', 'unit', 'description']);
  for (const k of Object.keys(f)) if (!allowed.has(k)) out.push(`${path}.${k}: unknown key`);
  if (!TYPES.includes(f.type as FieldType)) { out.push(`${path}.type: one of ${TYPES.join(', ')}`); return; }
  if (f.required !== undefined && typeof f.required !== 'boolean') out.push(`${path}.required: boolean`);
  if (f.filter !== undefined && f.filter !== true && f.filter !== false && f.filter !== 'range') out.push(`${path}.filter: true | false | "range"`);
  if (f.filter === 'range' && !['integer', 'money', 'datetime'].includes(f.type as string)) out.push(`${path}.filter: "range" .filter: "range" is only for integer, money, datetime`);
  if (f.search !== undefined && typeof f.search !== 'boolean') out.push(`${path}.search: boolean`);
  if (f.type === 'enum' && (!Array.isArray(f.values) || f.values.length === 0 || !f.values.every(v => typeof v === 'string'))) out.push(`${path}.values: a non-empty list of strings`);
  if (f.type === 'array') { if (f.items === undefined) out.push(`${path}.items: required for array`); else fieldSpecErrors(f.items, `${path}.items`, out); }
  if (f.type === 'object') {
    if (!isObj(f.fields)) out.push(`${path}.fields: required for object`);
    else for (const [k, v] of Object.entries(f.fields)) { if (!NAME_RE.test(k)) out.push(`${path}.fields.${k}: name [a-z_][a-z0-9_]*`); fieldSpecErrors(v, `${path}.${k}`, out); }
  }
  for (const k of ['min', 'max'] as const) if (f[k] !== undefined && !Number.isSafeInteger(f[k])) out.push(`${path}.${k}: an integer`);
}

export function schemaErrors(s: unknown): string[] {
  const out: string[] = [];
  if (!isObj(s)) return ['the schema must be an object'];
  if (s.v !== SCHEMA_VERSION) out.push('v: expected 0');
  if (typeof s.name !== 'string' || !s.name) out.push('name: a string');
  if (typeof s.version !== 'string' || !s.version) out.push('version: a string');
  if (!isObj(s.record_types) || Object.keys(s.record_types).length === 0) { out.push('record_types: a non-empty object'); return out; }
  for (const [t, spec] of Object.entries(s.record_types)) {
    const p = `record_types.${t}`;
    if (!TYPE_RE.test(t) || t.startsWith('accord.')) out.push(`${p}: record type [a-z0-9._-], not from the accord. namespace`);
    if (!isObj(spec) || !isObj(spec.fields)) { out.push(`${p}.fields: an object`); continue; }
    for (const [k, v] of Object.entries(spec.fields)) { if (!NAME_RE.test(k)) out.push(`${p}.fields.${k}: name [a-z_][a-z0-9_]*`); fieldSpecErrors(v, `${p}.${k}`, out); }
    if (spec.key !== undefined) {
      const kf = (spec.fields as Record<string, FieldSpec>)[spec.key as string];
      if (!kf || !['string', 'ref', 'did'].includes(kf.type) || !kf.required) out.push(`${p}.key: must point to a required string, ref or did field`);
    }
    if (spec.variants !== undefined) {
      const vr = spec.variants as Record<string, unknown>;
      const vf = isObj(vr) && typeof vr.field === 'string' ? (spec.fields as Record<string, FieldSpec>)[vr.field] : undefined;
      if (!vf || vf.type !== 'array' || vf.items?.type !== 'object') out.push(`${p}.variants.field: must point to a field that is an array of objects`);
      else if (typeof vr.attributes !== 'string' || vf.items.fields?.[vr.attributes]?.type !== 'map') out.push(`${p}.variants.attributes: must point to a map field inside the variant`);
      if (!Array.isArray(vr.axes) || !vr.axes.every(a => typeof a === 'string')) out.push(`${p}.variants.axes: a list of strings`);
    }
    if (spec.attribute_sets !== undefined) attributeSetsErrors(spec.attribute_sets, spec, `${p}.attribute_sets`, out);
  }
  return out;
}

// ---------- checking data against a schema ----------

function valueErrors(spec: FieldSpec, v: unknown, path: string, out: string[]): void {
  const len = (n: number) => {
    if (spec.min !== undefined && n < spec.min) out.push(`${path}: at least ${spec.min}`);
    if (spec.max !== undefined && n > spec.max) out.push(`${path}: at most ${spec.max}`);
  };
  switch (spec.type) {
    case 'string': case 'text':
      if (typeof v !== 'string') out.push(`${path}: a string`); else len(v.length); break;
    case 'integer':
      if (!Number.isSafeInteger(v)) out.push(`${path}: an integer`); else len(v as number); break;
    case 'boolean': if (typeof v !== 'boolean') out.push(`${path}: boolean`); break;
    case 'enum': if (!spec.values?.includes(v as string)) out.push(`${path}: one of ${spec.values?.join(', ')}`); break;
    case 'datetime': if (typeof v !== 'string' || !TIME_RE.test(v) || Number.isNaN(Date.parse(v))) out.push(`${path}: RFC 3339 UTC`); break;
    case 'did': if (!isDid(v)) out.push(`${path}: did`); break;
    case 'ref': if (typeof v !== 'string' || !HASH_ID_RE.test(v)) out.push(`${path}: record id sha256:<hex>`); break;
    case 'url': { let ok = false; try { ok = typeof v === 'string' && /^https?:$/.test(new URL(v).protocol); } catch { /* */ } if (!ok) out.push(`${path}: http(s) URL`); break; }
    case 'money':
      if (!isObj(v) || Object.keys(v).length !== 2 || !Number.isSafeInteger(v.amount) || (v.amount as number) < 0 || typeof v.currency !== 'string' || !CUR_RE.test(v.currency))
        out.push(`${path}: { amount: an integer ≥ 0 in minor units, currency: "XXX" "XXX" }`);
      break;
    case 'geo':
      if (!isObj(v) || Object.keys(v).length !== 2 || !Number.isSafeInteger(v.lat_e6) || !Number.isSafeInteger(v.lon_e6)
        || Math.abs(v.lat_e6 as number) > 90_000_000 || Math.abs(v.lon_e6 as number) > 180_000_000)
        out.push(`${path}: { lat_e6, lon_e6 } — degrees × 10⁶, integers`);
      break;
    case 'map':
      if (!isObj(v) || !Object.entries(v).every(([k, x]) => NAME_RE.test(k) && (typeof x === 'string' || typeof x === 'boolean' || Number.isSafeInteger(x) || (Array.isArray(x) && x.every(s => typeof s === 'string')))))
        out.push(`${path}: an object { name: string | integer | boolean | list of strings }`);
      break;
    case 'array':
      if (!Array.isArray(v)) { out.push(`${path}: an array`); break; }
      len(v.length);
      v.forEach((x, i) => valueErrors(spec.items!, x, `${path}[${i}]`, out));
      break;
    case 'object':
      if (!isObj(v)) { out.push(`${path}: an object`); break; }
      objectErrors(spec.fields!, v, path, out);
      break;
  }
}

function objectErrors(fields: Record<string, FieldSpec>, v: Record<string, unknown>, path: string, out: string[]): void {
  for (const k of Object.keys(v)) if (!(k in fields)) out.push(`${path}.${k}: the field is not described in the schema`);
  for (const [k, spec] of Object.entries(fields)) {
    if (!(k in v) || v[k] === null) { if (spec.required) out.push(`${path}.${k}: required field`); continue; }
    valueErrors(spec, v[k], `${path}.${k}`, out);
  }
}

/** Attribute sets that apply to a category value: from general to specific, merged. */
export function attributesFor(sets: AttributeSets, category: string): { listing: Record<string, AttrSpec>; variant: Record<string, AttrSpec>; strict: boolean; matched: string[] } {
  const matched = Object.keys(sets.sets).filter(k => category === k || category.startsWith(k + '.')).sort((a, b) => a.length - b.length);
  const out = { listing: {} as Record<string, AttrSpec>, variant: {} as Record<string, AttrSpec>, strict: false, matched };
  for (const k of matched) {
    const s = sets.sets[k]!;
    Object.assign(out.listing, s.listing ?? {});
    Object.assign(out.variant, s.variant ?? {});
    out.strict ||= !!s.strict;
  }
  return out;
}

function attrValueErrors(a: AttrSpec, v: unknown, path: string, out: string[]): void {
  const len = (n: number) => {
    if (a.min !== undefined && n < a.min) out.push(`${path}: at least ${a.min}${a.unit ? ' ' + a.unit : ''}`);
    if (a.max !== undefined && n > a.max) out.push(`${path}: at most ${a.max}${a.unit ? ' ' + a.unit : ''}`);
  };
  switch (a.type) {
    case 'string': if (typeof v !== 'string') out.push(`${path}: a string`); else len(v.length); break;
    case 'integer': if (!Number.isSafeInteger(v)) out.push(`${path}: an integer${a.unit ? ', ' + a.unit : ''}`); else len(v as number); break;
    case 'boolean': if (typeof v !== 'boolean') out.push(`${path}: boolean`); break;
    case 'enum': if (!a.values!.includes(v as string)) out.push(`${path}: one of ${a.values!.join(', ')}`); break;
    case 'date': if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z'))) out.push(`${path}: date YYYY-MM-DD`); break;
    case 'set': if (!Array.isArray(v) || !v.every(x => a.values!.includes(x))) out.push(`${path}: a list of ${a.values!.join(', ')}`); break;
  }
}

function attrsErrors(specs: Record<string, AttrSpec>, strict: boolean, m: unknown, path: string, out: string[]): void {
  const vals = isObj(m) ? m : {};
  for (const [n, a] of Object.entries(specs)) {
    if (!(n in vals)) { if (a.required) out.push(`${path}.${n}: required attribute`); continue; }
    attrValueErrors(a, vals[n], `${path}.${n}`, out);
  }
  if (strict) for (const n of Object.keys(vals)) if (!(n in specs)) out.push(`${path}.${n}: the attribute is not described for this category`);
}

function attributeErrors(spec: RecordTypeSpec, body: Record<string, unknown>, out: string[]): void {
  const as = spec.attribute_sets!;
  const cat = body[as.by];
  if (typeof cat !== 'string') return;
  const eff = attributesFor(as, cat);
  if (!eff.matched.length) return;
  if (as.listing_field) attrsErrors(eff.listing, eff.strict, body[as.listing_field], `body.${as.listing_field}`, out);
  if (spec.variants && Array.isArray(body[spec.variants.field])) (body[spec.variants.field] as unknown[]).forEach((v, i) =>
    attrsErrors(eff.variant, eff.strict, isObj(v) ? v[spec.variants!.attributes] : undefined, `body.${spec.variants!.field}[${i}].${spec.variants!.attributes}`, out));
}

/** Value of the object key for a record (or null if the type has no key). */
export function recordKey(schema: SchemaBody, recordType: string, body: unknown): string | null {
  const k = schema.record_types[recordType]?.key;
  if (!k || !isObj(body) || typeof body[k] !== 'string') return null;
  return body[k] as string;
}

/** Checks the body of a record of the given type against the schema. An empty list — the record fits. */
export function validateBySchema(schema: SchemaBody, recordType: string, body: unknown): string[] {
  const spec = schema.record_types[recordType];
  if (!spec) return [`record type ${recordType} is not described in schema ${schema.name}`];
  if (!isObj(body)) return ['body: an object'];
  const out: string[] = [];
  objectErrors(spec.fields, body, 'body', out);
  if (spec.attribute_sets) attributeErrors(spec, body, out);
  return out;
}

/** Schema identifier: sha256 of the canonical body. */
export const schemaId = (s: SchemaBody): HashId => hashId(s);
