// Новости для агента человека (ADR 0020). Ленту собирает агент, а не платформа:
//   — источники — свой список узлов (журналы редакций, подписка напрямую, паспорт проверяет сам агент);
//   — темы — подписка на запрос у индексаторов: новая запись под запрос приходит в момент приёма;
//   — одно событие от разных источников — одна карточка; независимые подтверждения считаются по якорям, пересказ
//     (факт, основанный на чужом факте) — не независимый;
//   — история правок — из журнала источника, отклики — из стандартной схемы откликов ядра.
import {
  subscribeStream, verifyQueryMatch, fetchLog, HttpChannel, distanceM, RESPONSES_SCHEMA_NAME, RT_COMMENT, RT_REACTION, RT_CHECK,
  MT_INDEXER_QUERY_WATCH, MT_INDEXER_QUERY_MATCH, parseCaptureToken, verifyCapture, type Did, type Json, type RecordId, type SignedRecord, type CheckVerdict, type Filter,
} from 'accord-core';
import type { Agent, Hit, QueryTemplate } from '../../src/index.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA, FACT, STORY, TRANSLATION, PERSON_DISCLOSE, anchorOf, type Fact, type Story, type Geo, type Translation } from './profile.ts';
import { purchase, play, fieldsOf, type ChainRef } from '../media/media.ts';
import { ACCESS_TYPE } from '../media/profile.ts';
import { postBond, complain, type Bond } from '../bond/bond.ts';
import type { Complaint } from '../bond/profile.ts';

/** Что интересно человеку. near — место самой записи (on: 'record'). */
export interface Interest { topics?: string[]; tags?: string[]; kind?: string; text?: string; lang?: string; since?: string; near?: Geo & { radius_m: number } }

export function template(i: Interest, type: typeof FACT | typeof STORY = FACT): QueryTemplate {
  const f: Filter[] = [{ path: 'status', op: 'eq', value: 'published' }];
  if (i.topics?.length) f.push({ path: 'topics', op: 'in', values: i.topics });
  if (i.tags?.length) f.push({ path: 'tags', op: 'in', values: i.tags });
  if (i.lang) f.push({ path: 'lang', op: 'eq', value: i.lang });
  if (type === FACT && i.kind) f.push({ path: 'kind', op: 'eq', value: i.kind });
  if (type === FACT && i.since) f.push({ path: 'happened_at', op: 'range', min: i.since });
  return { schema: SCHEMA, type, filters: f, ...(i.text ? { text: i.text } : {}), ...(i.near ? { near: { ...i.near, on: 'record' as const } } : {}) };
}

const newsIndexers = (a: Agent) => a.indexers().filter(x => x.schemas.some(s => s.name === SCHEMA));

/** Найти факты или материалы у всех индексаторов новостей и в своих источниках. */
export async function searchNews(a: Agent, i: Interest, type: typeof FACT | typeof STORY = FACT): Promise<Hit[]> {
  return (await a.searchEverywhere(template(i, type))).hits;
}

/** Подписаться на источник по ссылке: паспорт организации, журнал целиком, дальше — по подписке. */
export const followSource = (a: Agent, url: string) => a.nodes.add(url);

export interface NewsWatch { close(): void; ready: Promise<void> }
/**
 * Подписка на тему: у каждого индексатора новостей — подписка на запрос; у своих источников — по их журналам.
 * onHit получает каждую новую запись под интерес один раз. Записи проверяет сам агент: подпись и что подходит под запрос.
 */
export function watchNews(a: Agent, i: Interest, onHit: (h: Hit) => void, type: typeof FACT | typeof STORY = FACT): NewsWatch {
  const seen = new Set<RecordId>();
  const emit = (h: Hit) => { if (seen.has(h.id)) return; seen.add(h.id); try { onHit(h); } catch { /* */ } };
  const t = template(i, type);
  const closers: (() => void)[] = [];
  const ready: Promise<void>[] = [];
  for (const ix of newsIndexers(a)) {
    const b = a.bind(ix.did, t);
    if (!b) continue;
    const sub = subscribeStream(ix.url, a.keys, ix.did, MT_INDEXER_QUERY_WATCH, b.query as unknown as Json, { onEvent: env => {
      if (env.type !== MT_INDEXER_QUERY_MATCH) return;
      const v = verifyQueryMatch(env.body, { query: b.query, schema: b.schema.body });
      if (v.ok) emit({ ...v.hit, indexer: ix.did, schema: b.schema });
    } });
    closers.push(() => sub.close());
    ready.push(sub.ready);
  }
  // свои источники: на каждое изменение журнала — то же сопоставление, новое — дальше
  for (const h of a.nodes.search(t, a.did)?.hits ?? []) seen.add(h.id);
  closers.push(a.nodes.onChange(() => { for (const h of a.nodes.search(t, a.did)?.hits ?? []) emit(h); }));
  return { close: () => closers.forEach(c => c()), ready: Promise.all(ready).then(() => {}) };
}

// ---------- события ----------

export interface EventCard {
  kind: string; what: string; happened_at: string; place: string | null; zone: Geo | null;
  facts: Hit[];
  /** Якоря источников с собственными сообщениями (не пересказ). */
  sources: string[];
  independent: number;
  /** Сколько сообщений — пересказ чужого факта. */
  retold: number;
  /** Сколько фактов подкреплены проверенным свидетельством съёмки рядом с местом и временем факта (см. capturesOf). */
  captured: number;
}

/**
 * Склеить факты об одном событии: тот же вид, время в пределах окна, место рядом (или одно и то же название места, если
 * координат нет). Независимые — разные якоря (два аккаунта одной редакции — один источник), пересказ не считается.
 */
export function groupEvents(hits: Hit[], o: { window_ms?: number; radius_m?: number; captured?: Set<RecordId> } = {}): EventCard[] {
  const win = o.window_ms ?? 3 * 3_600_000, rad = o.radius_m ?? 3_000;
  const facts = hits.filter(h => h.record.type === FACT).sort((x, y) => Date.parse(fb(x).happened_at) - Date.parse(fb(y).happened_at));
  const cards: EventCard[] = [];
  const near = (c: EventCard, f: Fact) => c.zone && f.zone ? distanceM(c.zone, f.zone) <= rad : !c.zone && !f.zone ? (c.place ?? '').toLowerCase() === (f.place ?? '').toLowerCase() && !!f.place : false;
  for (const h of facts) {
    const f = fb(h);
    const c = cards.find(c => c.kind === f.kind && Math.abs(Date.parse(c.happened_at) - Date.parse(f.happened_at)) <= win && near(c, f));
    if (c) c.facts.push(h);
    else cards.push({ kind: f.kind, what: f.what, happened_at: f.happened_at, place: f.place ?? null, zone: f.zone ?? null, facts: [h], sources: [], independent: 0, retold: 0, captured: 0 });
  }
  for (const c of cards) {
    const ids = new Map(c.facts.map(h => [h.id, h.author]));
    const own = new Set<string>();
    for (const h of c.facts) {
      const retold = (fb(h).based_on ?? []).some(id => ids.has(id) && ids.get(id) !== h.author);
      if (retold) c.retold++; else own.add(anchorOf(h.claims, h.author));
    }
    c.sources = [...own];
    c.independent = own.size;
    c.captured = c.facts.filter(h => o.captured?.has(h.id)).length;
  }
  return cards.sort((x, y) => y.independent - x.independent || Date.parse(y.happened_at) - Date.parse(x.happened_at));
}
const fb = (h: Hit) => h.record.body as unknown as Fact;

// ---------- история правок ----------

export interface Version { seq: number; at: string; status: string; text: string; note: string | null }
/** Все версии записи (тот же code) — из журнала источника: правку не спрятать, старое остаётся. */
export async function history(a: Agent, h: Hit): Promise<Version[]> {
  const code = (h.record.body as { code: string }).code;
  let recs: SignedRecord[] = [h.record];
  if (h.url) { try { recs = (await fetchLog(new HttpChannel(h.url), a.keys, h.author)).records; } catch { /* источник недоступен — только то, что есть */ } }
  return recs.filter(r => r.type === h.record.type && r.schema === h.record.schema && (r.body as { code?: string }).code === code).map(r => {
    const b = r.body as unknown as Fact & Story;
    return { seq: r.seq, at: r.created_at, status: b.status, text: b.what ?? b.title, note: b.note ?? null };
  });
}

// ---------- отклики ----------

export type ResponseInput =
  | { kind: 'comment'; text: string; parent?: RecordId }
  | { kind: 'reaction'; value: string }
  | { kind: 'check'; verdict: CheckVerdict; text: string; evidence: string[] };

/** Откликнуться на запись: отклик ложится в журнал человека; индексатор новостей принимает его по своим правилам. */
export async function respond(a: Agent, h: Hit, x: ResponseInput, o: { publicUrl: string; indexer?: Did }) {
  const ix = o.indexer ?? (newsIndexers(a).find(i => i.did === h.indexer) ?? newsIndexers(a)[0])?.did;
  if (!ix) throw new Error('нет подключённого индексатора новостей');
  const about = { about: h.id, about_author: h.author };
  const [type, body] = x.kind === 'comment' ? [RT_COMMENT, { ...about, text: x.text, ...(x.parent ? { parent: x.parent } : {}) }]
    : x.kind === 'reaction' ? [RT_REACTION, { ...about, value: x.value }]
    : [RT_CHECK, { ...about, verdict: x.verdict, text: x.text, evidence: x.evidence }];
  return a.publishTo(ix, RESPONSES_SCHEMA_NAME, type, body as unknown as Json, { publicUrl: o.publicUrl, disclose: PERSON_DISCLOSE });
}

/** from_source — пишет сам автор записи (ответ редакции). */
export interface CommentNode { id: RecordId; text: string; by: string; anchor: string; at: string; from_source: boolean; replies: CommentNode[] }
export interface Discussion {
  comments: CommentNode[];
  /** Реакции: сколько разных людей (якорей). */
  reactions: Record<string, number>;
  checks: { verdict: CheckVerdict; text: string; evidence: string[]; by: string; anchor: string; at: string }[];
}

/** Кто: название организации, иначе «человек» (имени не видно — только якорь). */
export const who = (h: Hit) => typeof h.claims.legal_name === 'string' ? h.claims.legal_name : h.claims.organization ? 'организация' : 'человек';

/** Обсуждение записи у всех индексаторов, где есть схема откликов: дерево комментариев, реакции по людям, проверки. */
export async function discussion(a: Agent, id: RecordId): Promise<Discussion> {
  const of = async (type: string) => (await a.searchEverywhere({ schema: RESPONSES_SCHEMA_NAME, type, filters: [{ path: 'about', op: 'eq', value: id }] })).hits;
  const [cs, rs, ks] = await Promise.all([of(RT_COMMENT), of(RT_REACTION), of(RT_CHECK)]);
  const nodes = new Map<RecordId, CommentNode & { parent: RecordId | null }>();
  for (const h of cs.sort((x, y) => x.record.created_at.localeCompare(y.record.created_at))) {
    const b = h.record.body as { text: string; parent?: RecordId; about_author: Did };
    nodes.set(h.id, { id: h.id, text: b.text, by: who(h), anchor: anchorOf(h.claims, h.author), at: h.record.created_at, from_source: h.author === b.about_author, replies: [], parent: b.parent ?? null });
  }
  const roots: CommentNode[] = [];
  for (const n of nodes.values()) { const p = n.parent && nodes.get(n.parent); (p ? p.replies : roots).push(n); }
  const strip = (n: CommentNode & { parent?: RecordId | null }): CommentNode => ({ id: n.id, text: n.text, by: n.by, anchor: n.anchor, at: n.at, from_source: n.from_source, replies: n.replies.map(strip) });
  // по последнему отклику каждого человека
  const latest = (hs: Hit[]) => { const m = new Map<string, Hit>(); for (const h of hs.sort((x, y) => x.record.created_at.localeCompare(y.record.created_at))) m.set(anchorOf(h.claims, h.author), h); return [...m.entries()]; };
  const reactions: Record<string, number> = {};
  for (const [, h] of latest(rs)) { const v = (h.record.body as { value: string }).value; reactions[v] = (reactions[v] ?? 0) + 1; }
  const checks = latest(ks).map(([anchor, h]) => { const b = h.record.body as { verdict: CheckVerdict; text: string; evidence: string[] }; return { verdict: b.verdict, text: b.text, evidence: b.evidence, by: who(h), anchor, at: h.record.created_at }; });
  return { comments: roots.map(strip), reactions, checks };
}

// ---------- очевидец ----------

/** Сообщить факт с места как очевидец: место и хотя бы одно доказательство (хеш снимка). Запись — в журнале человека. */
export async function reportFact(a: Agent, f: Omit<Fact, 'status' | 'happened_at'> & { happened_at?: string }, o: { publicUrl: string; indexer?: Did }) {
  const ix = o.indexer ?? newsIndexers(a)[0]?.did;
  if (!ix) throw new Error('нет подключённого индексатора новостей');
  const body: Fact = { ...f, happened_at: f.happened_at ?? new Date().toISOString(), status: 'published' };
  return a.publishTo(ix, SCHEMA, FACT, body as unknown as Json, { publicUrl: o.publicUrl, disclose: PERSON_DISCLOSE });
}

// ---------- свидетельства съёмки ----------

export interface CaptureCheck {
  ok: boolean; errors: string[];
  device: Did | null; maker: string | null; model: string | null; taken_at: string | null;
  /** Расстояние от места съёмки до места факта, м (null — у одного из них нет места). */
  distance_m: number | null;
  /** Проверено, снято рядом (radius_m) и в пределах окна от времени факта. */
  matches: boolean;
}
/**
 * Свидетельства съёмки факта — своей картиной доверия агента (производитель аккредитован у тех, кому верит человек;
 * паспорт устройства не отозван). Индексатор их тоже проверяет, но верить ему на слово агент не обязан.
 */
export async function capturesOf(a: Agent, h: Hit, o: { radius_m?: number; window_ms?: number } = {}): Promise<CaptureCheck[]> {
  const f = h.record.body as unknown as Fact;
  if (!f.captures?.length) return [];
  const view = (await a.trust()).view;
  const rad = o.radius_m ?? 1_000, win = o.window_ms ?? 3 * 3_600_000;
  return f.captures.map(t => {
    const c = parseCaptureToken(t);
    if (!c) return { ok: false, errors: ['не свидетельство съёмки'], device: null, maker: null, model: null, taken_at: null, distance_m: null, matches: false };
    const v = verifyCapture(c, view);
    const distance_m = c.zone && f.zone ? Math.round(distanceM(c.zone, f.zone)) : null;
    const inTime = Math.abs(Date.parse(c.taken_at) - Date.parse(f.happened_at)) <= win;
    const listed = (f.evidence ?? []).includes(c.hash);
    const claims = v.ok ? v.claims : {};
    return { ok: v.ok, errors: v.ok ? [] : v.errors, device: c.device, maker: typeof claims.maker === 'string' ? claims.maker : null, model: typeof claims.model === 'string' ? claims.model : null,
      taken_at: c.taken_at, distance_m, matches: v.ok && listed && inTime && distance_m !== null && distance_m <= rad };
  });
}

// ---------- залог очевидца и жалобы ----------

const bondFile = (a: Agent) => join(a.dir, 'news-bonds.json');
const bonds = (a: Agent): (Bond & { indexer: Did })[] => existsSync(bondFile(a)) ? JSON.parse(readFileSync(bondFile(a), 'utf8')) : [];
/** Действующий залог очевидца у индексатора (срок не кончился). */
export const activeBond = (a: Agent, indexer?: Did) => bonds(a).filter(b => (!indexer || b.indexer === indexer) && Date.parse(b.until) > Date.now()).at(-1) ?? null;
/**
 * Внести залог очевидца индексатору новостей: с ним лимит фактов выше. Залог вернётся сам в срок; потерять его можно,
 * только если на факт пожаловались, индексатор открыл спор и арбитр решил, что факт ложный.
 */
export async function witnessBond(a: Agent, o: { chain: ChainRef; indexer?: Did; maxDeposit?: number }): Promise<Bond & { indexer: Did }> {
  const ix = newsIndexers(a).find(i => !o.indexer || i.did === o.indexer);
  if (!ix) throw new Error('нет подключённого индексатора новостей');
  const b = await postBond(a, { did: ix.did, url: ix.url }, { witness: true }, { chain: o.chain, ...(o.maxDeposit !== undefined ? { maxDeposit: o.maxDeposit } : {}) });
  const x = { ...b, indexer: ix.did };
  writeFileSync(bondFile(a), JSON.stringify([...bonds(a), x], null, 2));
  return x;
}
/** Пожаловаться индексатору новостей на запись (например, ложный факт очевидца). Спор открывает индексатор. */
export async function complainNews(a: Agent, h: Hit, c: { text: string; evidence: string[] }): Promise<Complaint> {
  const ix = newsIndexers(a).find(i => i.did === h.indexer) ?? newsIndexers(a)[0];
  if (!ix) throw new Error('нет подключённого индексатора новостей');
  return complain(a, { did: ix.did, url: ix.url }, { about: h.id, ...c });
}

// ---------- переводы ----------

/** Переводы записи у индексаторов новостей: кто перевёл — тот и подписал. lang — только на этот язык. */
export async function translations(a: Agent, id: RecordId, lang?: string): Promise<{ hit: Hit; t: Translation }[]> {
  const f: Filter[] = [{ path: 'of', op: 'eq', value: id }, ...(lang ? [{ path: 'lang', op: 'eq' as const, value: lang }] : [])];
  return (await a.searchEverywhere({ schema: SCHEMA, type: TRANSLATION, filters: f })).hits.map(h => ({ hit: h, t: h.record.body as unknown as Translation }));
}

// ---------- платные материалы: агент платит сам в пределах правила человека ----------

export interface Money { amount: number; currency: string }
/** Правило человека: сколько в месяц и сколько за один материал агент может тратить на новости без вопроса. */
export interface NewsBudget { monthly: Money; per_item: Money }
interface Spent { at: string; amount: number; currency: string; code: string; source: Did }
const budgetFile = (a: Agent) => join(a.dir, 'news-budget.json');
const readBudget = (a: Agent): { rule: NewsBudget | null; spent: Spent[] } => existsSync(budgetFile(a)) ? JSON.parse(readFileSync(budgetFile(a), 'utf8')) : { rule: null, spent: [] };
export function setBudget(a: Agent, rule: NewsBudget | null) { writeFileSync(budgetFile(a), JSON.stringify({ ...readBudget(a), rule }, null, 2)); }
export function budget(a: Agent): { rule: NewsBudget | null; spent_this_month: Money | null } {
  const b = readBudget(a), m = new Date().toISOString().slice(0, 7);
  return { rule: b.rule, spent_this_month: b.rule ? { amount: b.spent.filter(s => s.at.startsWith(m) && s.currency === b.rule!.monthly.currency).reduce((n, s) => n + s.amount, 0), currency: b.rule.monthly.currency } : null };
}
/** Почему агент не может купить сам (null — может). */
export function overBudget(a: Agent, price: Money): string | null {
  const { rule, spent_this_month } = budget(a);
  if (!rule) return 'человек не задал бюджет на новости';
  if (price.currency !== rule.per_item.currency || price.currency !== rule.monthly.currency) return `цена в ${price.currency}, бюджет — в ${rule.monthly.currency}`;
  if (price.amount > rule.per_item.amount) return `дороже ${rule.per_item.amount / 100} ${rule.per_item.currency} за материал`;
  if (spent_this_month!.amount + price.amount > rule.monthly.amount) return `бюджет месяца ${rule.monthly.amount / 100} ${rule.monthly.currency} кончится`;
  return null;
}

export class NeedsConsent extends Error { constructor(readonly price: Money, readonly reason: string) { super(`нужно согласие человека: ${reason}`); } }

/**
 * Полный текст материала. Бесплатный — как есть. Платный: уже куплен — по коду владения; нет — агент покупает сам,
 * если цена в пределах бюджета (consent: true — человек согласился на эту покупку сверх правила), иначе NeedsConsent.
 */
export async function readStory(a: Agent, h: Hit, o: { chain: ChainRef; consent?: boolean }): Promise<{ text: string; bought: Money | null }> {
  const s = h.record.body as unknown as Story;
  if (!s.price) return { text: s.text, bought: null };
  if (!h.url) throw new Error('у источника неизвестен адрес');
  const svc = { did: h.author, url: h.url };
  const owned = a.documents.list(ACCESS_TYPE).some(d => fieldsOf(d).item === s.code);
  if (owned) { try { return { text: (await play(a, svc, s.code)).content, bought: null }; } catch { /* доступ не этого источника — купить */ } }
  const why = overBudget(a, s.price);
  if (why && !o.consent) throw new NeedsConsent(s.price, why);
  const r = await purchase(a, svc, { item: s.code }, { chain: o.chain, maxPrice: s.price.amount });
  const b = readBudget(a);
  b.spent.push({ at: new Date().toISOString(), amount: r.price.amount, currency: r.price.currency, code: s.code, source: h.author });
  writeFileSync(budgetFile(a), JSON.stringify(b, null, 2));
  return { text: (await play(a, svc, s.code)).content, bought: r.price };
}

// ---------- проверки по записям и доверенные проверяющие ----------

/** Проверки сразу по многим записям (один запрос на индексатор). trusted — якоря проверяющих, которым доверяет человек. */
export async function checksFor(a: Agent, ids: RecordId[], trusted: string[] = []) {
  const out = new Map<RecordId, { verdict: CheckVerdict; by: string; anchor: string; trusted: boolean }[]>();
  if (!ids.length) return out;
  const hits = (await a.searchEverywhere({ schema: RESPONSES_SCHEMA_NAME, type: RT_CHECK, filters: [{ path: 'about', op: 'in', values: ids }] })).hits;
  for (const h of hits) {
    const b = h.record.body as { about: RecordId; verdict: CheckVerdict };
    const anchor = anchorOf(h.claims, h.author);
    const l = out.get(b.about) ?? [];
    l.push({ verdict: b.verdict, by: who(h), anchor, trusted: trusted.includes(anchor) });
    out.set(b.about, l);
  }
  return out;
}
