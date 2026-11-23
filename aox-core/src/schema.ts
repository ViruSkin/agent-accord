// Мета-схема: язык, на котором индексатор описывает принимаемые данные. spec: 03 §Схемы индексатора
import { isDid } from './identity.ts';
import { HASH_ID_RE, hashId, type HashId, type Json } from './canonical.ts';

/**
 * Тип записи в журнале индексатора, публикующей схему.
 * Идентификатор схемы — хеш её тела (schemaId), поэтому одна и та же схема у разных
 * индексаторов имеет один id, и участник публикует данные под неё один раз.
 */
export const RT_SCHEMA = 'aox.schema';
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

export interface RecordTypeSpec {
  fields: Record<string, FieldSpec>;
  /**
   * Ключ объекта: поле, по которому новые записи заменяют старые (например, артикул).
   * Действует последняя по seq запись автора с тем же типом и ключом.
   */
  key?: string;
  /** Оси вариантов: какие ключи внутри вариантов отличают их друг от друга. */
  variants?: { field: string; attributes: string; axes: string[] };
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
    if (!TYPE_RE.test(t) || t.startsWith('aox.')) out.push(`${p}: тип записи [a-z0-9._-], не из пространства aox.`);
    if (!isObj(spec) || !isObj(spec.fields)) { out.push(`${p}.fields: объект`); continue; }
    for (const [k, v] of Object.entries(spec.fields)) { if (!NAME_RE.test(k)) out.push(`${p}.fields.${k}: имя [a-z_][a-z0-9_]*`); fieldSpecErrors(v, `${p}.${k}`, out); }
    if (spec.key !== undefined) {
      const kf = (spec.fields as Record<string, FieldSpec>)[spec.key as string];
      if (!kf || kf.type !== 'string' || !kf.required) out.push(`${p}.key: должно указывать на обязательное поле string`);
    }
    if (spec.variants !== undefined) {
      const vr = spec.variants as Record<string, unknown>;
      const vf = isObj(vr) && typeof vr.field === 'string' ? (spec.fields as Record<string, FieldSpec>)[vr.field] : undefined;
      if (!vf || vf.type !== 'array' || vf.items?.type !== 'object') out.push(`${p}.variants.field: должно указывать на поле-массив объектов`);
      else if (typeof vr.attributes !== 'string' || vf.items.fields?.[vr.attributes]?.type !== 'map') out.push(`${p}.variants.attributes: должно указывать на поле map внутри варианта`);
      if (!Array.isArray(vr.axes) || !vr.axes.every(a => typeof a === 'string')) out.push(`${p}.variants.axes: список строк`);
    }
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
      if (!isObj(v) || !Object.entries(v).every(([k, x]) => NAME_RE.test(k) && (typeof x === 'string' || typeof x === 'boolean' || Number.isSafeInteger(x))))
        out.push(`${path}: объект { имя: строка | целое | boolean }`);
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
  return out;
}

/** Идентификатор схемы: sha256 от канонического тела. */
export const schemaId = (s: SchemaBody): HashId => hashId(s);
