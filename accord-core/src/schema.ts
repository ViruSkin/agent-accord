// Мета-схема: язык, на котором индексатор описывает принимаемые данные. spec: 03 §Схемы индексатора
import { isDid } from './identity.ts';
import { HASH_ID_RE, hashId, type HashId, type Json } from './canonical.ts';

/**
 * Тип записи в журнале индексатора, публикующей схему.
 * Идентификатор схемы — хеш её тела (schemaId), поэтому одна и та же схема у разных
 * индексаторов имеет один id, и участник публикует данные под неё один раз.
 */
export const RT_SCHEMA = 'accord.schema';
export const SCHEMA_VERSION = 0;

export type FieldType =
  | 'string' | 'text' | 'integer' | 'boolean' | 'enum' | 'datetime' | 'did' | 'ref' | 'url'
  | 'money' | 'geo' | 'object' | 'array' | 'map';

export interface FieldSpec {
  type: FieldType;
  required?: boolean;
  /** По полю можно фильтровать: true — на равенство, 'range' — диапазоном. */
  filter?: boolean | 'range';
  /** Поле участвует в текстовом поиске. */
  search?: boolean;
  values?: string[];                     // enum
  items?: FieldSpec;                     // array
  fields?: Record<string, FieldSpec>;    // object
  min?: number; max?: number;            // integer; для строк и массивов — длина
  unit?: string;                         // справочно: г, мл, шт…
  description?: string;
}

/** Описание атрибута в наборе категории. Значение в записи — строка, целое, boolean или список строк (set). */
export interface AttrSpec {
  type: 'string' | 'integer' | 'boolean' | 'enum' | 'date' | 'set';
  required?: boolean;
  values?: string[];                     // enum, set
  min?: number; max?: number;            // integer; для строк — длина
  unit?: string;                         // г, мм, мл, мес., Вт…
  /** Атрибут — ось варианта (размер, цвет, объём): различает варианты одной позиции. */
  axis?: boolean;
  filter?: boolean | 'range';
  description?: string;
}

/** Набор атрибутов категории: для позиции целиком и для каждого варианта. */
export interface AttributeSet {
  description?: string;
  listing?: Record<string, AttrSpec>;
  variant?: Record<string, AttrSpec>;
  /** Только описанные атрибуты: неописанные — ошибка. По умолчанию — можно и другие. */
  strict?: boolean;
}

/**
 * Атрибуты по категориям: значение поля by (например, category) выбирает наборы. Категории
 * иерархичны через точку: для "apparel.shoes" действуют наборы "apparel" и "apparel.shoes"
 * (уточнённый дополняет и переопределяет общий).
 */
export interface AttributeSets {
  by: string;
  /** Поле-map позиции, куда пишутся атрибуты позиции (например, specs). */
  listing_field?: string;
  sets: Record<string, AttributeSet>;
}

export interface RecordTypeSpec {
  fields: Record<string, FieldSpec>;
  /**
   * Ключ объекта: поле, по которому новые записи заменяют старые (например, артикул).
   * Действует последняя по seq запись автора с тем же типом и ключом.
   */
  key?: string;
  /** Оси вариантов: какие ключи внутри вариантов отличают их друг от друга. */
  variants?: { field: string; attributes: string; axes: string[] };
  /** Атрибуты по категориям — проверяются при приёме записи. */
  attribute_sets?: AttributeSets;
  description?: string;
}

export interface SchemaBody {
  v: 0;
  name: string;
  version: string;
  record_types: Record<string, RecordTypeSpec>;
  /** Условия индексатора: свободная форма. */
  terms?: Json;
  description?: string;
}

const TYPES: FieldType[] = ['string', 'text', 'integer', 'boolean', 'enum', 'datetime', 'did', 'ref', 'url', 'money', 'geo', 'object', 'array', 'map'];
const TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const NAME_RE = /^[a-z_][a-z0-9_]*$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const CUR_RE = /^[A-Z]{3}$/;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// ---------- проверка самой схемы ----------

const ATTR_TYPES = ['string', 'integer', 'boolean', 'enum', 'date', 'set'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function attrSpecErrors(a: unknown, path: string, out: string[]): void {
  if (!isObj(a)) { out.push(`${path}: описание атрибута — объект`); return; }
  const allowed = new Set(['type', 'required', 'values', 'min', 'max', 'unit', 'axis', 'filter', 'description']);
  for (const k of Object.keys(a)) if (!allowed.has(k)) out.push(`${path}.${k}: неизвестный ключ`);
  if (!ATTR_TYPES.includes(a.type as string)) { out.push(`${path}.type: один из ${ATTR_TYPES.join(', ')}`); return; }
  if ((a.type === 'enum' || a.type === 'set') && (!Array.isArray(a.values) || !a.values.length || !a.values.every(v => typeof v === 'string'))) out.push(`${path}.values: непустой список строк`);
  if (a.filter === 'range' && a.type !== 'integer' && a.type !== 'date') out.push(`${path}.filter: "range" только для integer и date`);
  for (const k of ['min', 'max'] as const) if (a[k] !== undefined && !Number.isSafeInteger(a[k])) out.push(`${path}.${k}: целое`);
}

function attributeSetsErrors(as: unknown, spec: Record<string, unknown>, p: string, out: string[]): void {
  if (!isObj(as) || typeof as.by !== 'string' || !isObj(as.sets)) { out.push(`${p}: { by, listing_field?, sets }`); return; }
  const fields = spec.fields as Record<string, FieldSpec>;
  if (!fields[as.by] || !['string', 'enum'].includes(fields[as.by]!.type)) out.push(`${p}.by: должно указывать на поле string или enum`);
  if (as.listing_field !== undefined && fields[as.listing_field as string]?.type !== 'map') out.push(`${p}.listing_field: должно указывать на поле map`);
  const axes = (spec.variants as { axes?: string[] } | undefined)?.axes ?? [];
  for (const [cat, set] of Object.entries(as.sets)) {
    const sp = `${p}.sets.${cat}`;
    if (!/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(cat)) out.push(`${sp}: категория a.b.c`);
    if (!isObj(set)) { out.push(`${sp}: объект`); continue; }
    if (set.listing !== undefined && as.listing_field === undefined) out.push(`${sp}.listing: в схеме нет listing_field`);
    if (set.variant !== undefined && !spec.variants) out.push(`${sp}.variant: у типа записи нет вариантов`);
    for (const level of ['listing', 'variant'] as const) {
      const attrs = set[level];
      if (attrs === undefined) continue;
      if (!isObj(attrs)) { out.push(`${sp}.${level}: объект`); continue; }
      for (const [n, a] of Object.entries(attrs)) {
        if (!NAME_RE.test(n)) out.push(`${sp}.${level}.${n}: имя [a-z_][a-z0-9_]*`);
        attrSpecErrors(a, `${sp}.${level}.${n}`, out);
        if (isObj(a) && a.axis && (level !== 'variant' || !axes.includes(n))) out.push(`${sp}.${level}.${n}: ось — только атрибут варианта из variants.axes`);
      }
    }
  }
}

function fieldSpecErrors(f: unknown, path: string, out: string[]): void {
  if (!isObj(f)) { out.push(`${path}: описание поля — объект`); return; }
  const allowed = new Set(['type', 'required', 'filter', 'search', 'values', 'items', 'fields', 'min', 'max', 'unit', 'description']);
  for (const k of Object.keys(f)) if (!allowed.has(k)) out.push(`${path}.${k}: неизвестный ключ`);
  if (!TYPES.includes(f.type as FieldType)) { out.push(`${path}.type: один из ${TYPES.join(', ')}`); return; }
  if (f.required !== undefined && typeof f.required !== 'boolean') out.push(`${path}.required: boolean`);
  if (f.filter !== undefined && f.filter !== true && f.filter !== false && f.filter !== 'range') out.push(`${path}.filter: true | false | "range"`);
  if (f.filter === 'range' && !['integer', 'money', 'datetime'].includes(f.type as string)) out.push(`${path}.filter: "range" только для integer, money, datetime`);
  if (f.search !== undefined && typeof f.search !== 'boolean') out.push(`${path}.search: boolean`);
  if (f.type === 'enum' && (!Array.isArray(f.values) || f.values.length === 0 || !f.values.every(v => typeof v === 'string'))) out.push(`${path}.values: непустой список строк`);
  if (f.type === 'array') { if (f.items === undefined) out.push(`${path}.items: обязателен для array`); else fieldSpecErrors(f.items, `${path}.items`, out); }
  if (f.type === 'object') {
    if (!isObj(f.fields)) out.push(`${path}.fields: обязателен для object`);
    else for (const [k, v] of Object.entries(f.fields)) { if (!NAME_RE.test(k)) out.push(`${path}.fields.${k}: имя [a-z_][a-z0-9_]*`); fieldSpecErrors(v, `${path}.${k}`, out); }
  }
  for (const k of ['min', 'max'] as const) if (f[k] !== undefined && !Number.isSafeInteger(f[k])) out.push(`${path}.${k}: целое`);
}

export function schemaErrors(s: unknown): string[] {
  const out: string[] = [];
  if (!isObj(s)) return ['схема — объект'];
  if (s.v !== SCHEMA_VERSION) out.push('v: ожидается 0');
  if (typeof s.name !== 'string' || !s.name) out.push('name: строка');
  if (typeof s.version !== 'string' || !s.version) out.push('version: строка');
  if (!isObj(s.record_types) || Object.keys(s.record_types).length === 0) { out.push('record_types: непустой объект'); return out; }
  for (const [t, spec] of Object.entries(s.record_types)) {
    const p = `record_types.${t}`;
    if (!TYPE_RE.test(t) || t.startsWith('accord.')) out.push(`${p}: тип записи [a-z0-9._-], не из пространства accord.`);
    if (!isObj(spec) || !isObj(spec.fields)) { out.push(`${p}.fields: объект`); continue; }
    for (const [k, v] of Object.entries(spec.fields)) { if (!NAME_RE.test(k)) out.push(`${p}.fields.${k}: имя [a-z_][a-z0-9_]*`); fieldSpecErrors(v, `${p}.${k}`, out); }
    if (spec.key !== undefined) {
      const kf = (spec.fields as Record<string, FieldSpec>)[spec.key as string];
      if (!kf || !['string', 'ref', 'did'].includes(kf.type) || !kf.required) out.push(`${p}.key: должно указывать на обязательное поле string, ref или did`);
    }
    if (spec.variants !== undefined) {
      const vr = spec.variants as Record<string, unknown>;
      const vf = isObj(vr) && typeof vr.field === 'string' ? (spec.fields as Record<string, FieldSpec>)[vr.field] : undefined;
      if (!vf || vf.type !== 'array' || vf.items?.type !== 'object') out.push(`${p}.variants.field: должно указывать на поле-массив объектов`);
      else if (typeof vr.attributes !== 'string' || vf.items.fields?.[vr.attributes]?.type !== 'map') out.push(`${p}.variants.attributes: должно указывать на поле map внутри варианта`);
      if (!Array.isArray(vr.axes) || !vr.axes.every(a => typeof a === 'string')) out.push(`${p}.variants.axes: список строк`);
    }
    if (spec.attribute_sets !== undefined) attributeSetsErrors(spec.attribute_sets, spec, `${p}.attribute_sets`, out);
  }
  return out;
}

// ---------- проверка данных по схеме ----------

function valueErrors(spec: FieldSpec, v: unknown, path: string, out: string[]): void {
  const len = (n: number) => {
    if (spec.min !== undefined && n < spec.min) out.push(`${path}: не меньше ${spec.min}`);
    if (spec.max !== undefined && n > spec.max) out.push(`${path}: не больше ${spec.max}`);
  };
  switch (spec.type) {
    case 'string': case 'text':
      if (typeof v !== 'string') out.push(`${path}: строка`); else len(v.length); break;
    case 'integer':
      if (!Number.isSafeInteger(v)) out.push(`${path}: целое`); else len(v as number); break;
    case 'boolean': if (typeof v !== 'boolean') out.push(`${path}: boolean`); break;
    case 'enum': if (!spec.values?.includes(v as string)) out.push(`${path}: одно из ${spec.values?.join(', ')}`); break;
    case 'datetime': if (typeof v !== 'string' || !TIME_RE.test(v) || Number.isNaN(Date.parse(v))) out.push(`${path}: RFC 3339 UTC`); break;
    case 'did': if (!isDid(v)) out.push(`${path}: did`); break;
    case 'ref': if (typeof v !== 'string' || !HASH_ID_RE.test(v)) out.push(`${path}: id записи sha256:<hex>`); break;
    case 'url': { let ok = false; try { ok = typeof v === 'string' && /^https?:$/.test(new URL(v).protocol); } catch { /* */ } if (!ok) out.push(`${path}: http(s) URL`); break; }
    case 'money':
      if (!isObj(v) || Object.keys(v).length !== 2 || !Number.isSafeInteger(v.amount) || (v.amount as number) < 0 || typeof v.currency !== 'string' || !CUR_RE.test(v.currency))
        out.push(`${path}: { amount: целое ≥ 0 в минимальных единицах, currency: "XXX" }`);
      break;
    case 'geo':
      if (!isObj(v) || Object.keys(v).length !== 2 || !Number.isSafeInteger(v.lat_e6) || !Number.isSafeInteger(v.lon_e6)
        || Math.abs(v.lat_e6 as number) > 90_000_000 || Math.abs(v.lon_e6 as number) > 180_000_000)
        out.push(`${path}: { lat_e6, lon_e6 } — градусы × 10⁶, целые`);
      break;
    case 'map':
      if (!isObj(v) || !Object.entries(v).every(([k, x]) => NAME_RE.test(k) && (typeof x === 'string' || typeof x === 'boolean' || Number.isSafeInteger(x) || (Array.isArray(x) && x.every(s => typeof s === 'string')))))
        out.push(`${path}: объект { имя: строка | целое | boolean | список строк }`);
      break;
    case 'array':
      if (!Array.isArray(v)) { out.push(`${path}: массив`); break; }
      len(v.length);
      v.forEach((x, i) => valueErrors(spec.items!, x, `${path}[${i}]`, out));
      break;
    case 'object':
      if (!isObj(v)) { out.push(`${path}: объект`); break; }
      objectErrors(spec.fields!, v, path, out);
      break;
  }
}

function objectErrors(fields: Record<string, FieldSpec>, v: Record<string, unknown>, path: string, out: string[]): void {
  for (const k of Object.keys(v)) if (!(k in fields)) out.push(`${path}.${k}: поле не описано в схеме`);
  for (const [k, spec] of Object.entries(fields)) {
    if (!(k in v) || v[k] === null) { if (spec.required) out.push(`${path}.${k}: обязательное поле`); continue; }
    valueErrors(spec, v[k], `${path}.${k}`, out);
  }
}

/** Наборы атрибутов, действующие для значения категории: от общего к уточнённому, слитые. */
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
    if (a.min !== undefined && n < a.min) out.push(`${path}: не меньше ${a.min}${a.unit ? ' ' + a.unit : ''}`);
    if (a.max !== undefined && n > a.max) out.push(`${path}: не больше ${a.max}${a.unit ? ' ' + a.unit : ''}`);
  };
  switch (a.type) {
    case 'string': if (typeof v !== 'string') out.push(`${path}: строка`); else len(v.length); break;
    case 'integer': if (!Number.isSafeInteger(v)) out.push(`${path}: целое${a.unit ? ', ' + a.unit : ''}`); else len(v as number); break;
    case 'boolean': if (typeof v !== 'boolean') out.push(`${path}: boolean`); break;
    case 'enum': if (!a.values!.includes(v as string)) out.push(`${path}: одно из ${a.values!.join(', ')}`); break;
    case 'date': if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z'))) out.push(`${path}: дата ГГГГ-ММ-ДД`); break;
    case 'set': if (!Array.isArray(v) || !v.every(x => a.values!.includes(x))) out.push(`${path}: список из ${a.values!.join(', ')}`); break;
  }
}

function attrsErrors(specs: Record<string, AttrSpec>, strict: boolean, m: unknown, path: string, out: string[]): void {
  const vals = isObj(m) ? m : {};
  for (const [n, a] of Object.entries(specs)) {
    if (!(n in vals)) { if (a.required) out.push(`${path}.${n}: обязательный атрибут`); continue; }
    attrValueErrors(a, vals[n], `${path}.${n}`, out);
  }
  if (strict) for (const n of Object.keys(vals)) if (!(n in specs)) out.push(`${path}.${n}: атрибут не описан для этой категории`);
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

/** Значение ключа объекта для записи (или null, если у типа нет ключа). */
export function recordKey(schema: SchemaBody, recordType: string, body: unknown): string | null {
  const k = schema.record_types[recordType]?.key;
  if (!k || !isObj(body) || typeof body[k] !== 'string') return null;
  return body[k] as string;
}

/** Проверяет тело записи данного типа по схеме. Пустой список — запись подходит. */
export function validateBySchema(schema: SchemaBody, recordType: string, body: unknown): string[] {
  const spec = schema.record_types[recordType];
  if (!spec) return [`тип записи ${recordType} не описан в схеме ${schema.name}`];
  if (!isObj(body)) return ['body: объект'];
  const out: string[] = [];
  objectErrors(spec.fields, body, 'body', out);
  if (spec.attribute_sets) attributeErrors(spec, body, out);
  return out;
}

/** Идентификатор схемы: sha256 от канонического тела. */
export const schemaId = (s: SchemaBody): HashId => hashId(s);
