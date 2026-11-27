// Новости для агента человека (ADR 0020). Ленту собирает агент, а не платформа:
//   — источники — свой список узлов (журналы редакций, подписка напрямую, паспорт проверяет сам агент);
//   — темы — подписка на запрос у индексаторов: новая запись под запрос приходит в момент приёма;
//   — одно событие от разных источников — одна карточка; независимые подтверждения считаются по якорям, пересказ
//     (факт, основанный на чужом факте) — не независимый;
//   — история правок — из журнала источника, отклики — из стандартной схемы откликов ядра.
import {
  subscribeStream, verifyQueryMatch, fetchLog, HttpChannel, distanceM, RESPONSES_SCHEMA_NAME, RT_COMMENT, RT_REACTION, RT_CHECK,
  MT_INDEXER_QUERY_WATCH, MT_INDEXER_QUERY_MATCH, type Did, type Json, type RecordId, type SignedRecord, type CheckVerdict, type Filter,
} from 'aox-core';
import type { Agent, Hit, QueryTemplate } from '../../src/index.ts';
import { SCHEMA, FACT, STORY, PERSON_DISCLOSE, anchorOf, type Fact, type Story, type Geo } from './profile.ts';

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
}

/**
 * Склеить факты об одном событии: тот же вид, время в пределах окна, место рядом (или одно и то же название места, если
 * координат нет). Независимые — разные якоря (два аккаунта одной редакции — один источник), пересказ не считается.
 */
export function groupEvents(hits: Hit[], o: { window_ms?: number; radius_m?: number } = {}): EventCard[] {
  const win = o.window_ms ?? 3 * 3_600_000, rad = o.radius_m ?? 3_000;
  const facts = hits.filter(h => h.record.type === FACT).sort((x, y) => Date.parse(fb(x).happened_at) - Date.parse(fb(y).happened_at));
  const cards: EventCard[] = [];
  const near = (c: EventCard, f: Fact) => c.zone && f.zone ? distanceM(c.zone, f.zone) <= rad : !c.zone && !f.zone ? (c.place ?? '').toLowerCase() === (f.place ?? '').toLowerCase() && !!f.place : false;
  for (const h of facts) {
    const f = fb(h);
    const c = cards.find(c => c.kind === f.kind && Math.abs(Date.parse(c.happened_at) - Date.parse(f.happened_at)) <= win && near(c, f));
    if (c) c.facts.push(h);
    else cards.push({ kind: f.kind, what: f.what, happened_at: f.happened_at, place: f.place ?? null, zone: f.zone ?? null, facts: [h], sources: [], independent: 0, retold: 0 });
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

export interface CommentNode { id: RecordId; text: string; by: string; anchor: string; at: string; replies: CommentNode[] }
export interface Discussion {
  comments: CommentNode[];
  /** Реакции: сколько разных людей (якорей). */
  reactions: Record<string, number>;
  checks: { verdict: CheckVerdict; text: string; evidence: string[]; by: string; anchor: string; at: string }[];
}

const who = (h: Hit) => typeof h.claims.legal_name === 'string' ? h.claims.legal_name : typeof h.claims.name === 'string' ? h.claims.name : 'человек';

/** Обсуждение записи у всех индексаторов, где есть схема откликов: дерево комментариев, реакции по людям, проверки. */
export async function discussion(a: Agent, id: RecordId): Promise<Discussion> {
  const of = async (type: string) => (await a.searchEverywhere({ schema: RESPONSES_SCHEMA_NAME, type, filters: [{ path: 'about', op: 'eq', value: id }] })).hits;
  const [cs, rs, ks] = await Promise.all([of(RT_COMMENT), of(RT_REACTION), of(RT_CHECK)]);
  const nodes = new Map<RecordId, CommentNode & { parent: RecordId | null }>();
  for (const h of cs.sort((x, y) => x.record.created_at.localeCompare(y.record.created_at))) {
    const b = h.record.body as { text: string; parent?: RecordId };
    nodes.set(h.id, { id: h.id, text: b.text, by: who(h), anchor: anchorOf(h.claims, h.author), at: h.record.created_at, replies: [], parent: b.parent ?? null });
  }
  const roots: CommentNode[] = [];
  for (const n of nodes.values()) { const p = n.parent && nodes.get(n.parent); (p ? p.replies : roots).push(n); }
  const strip = (n: CommentNode & { parent?: RecordId | null }): CommentNode => ({ id: n.id, text: n.text, by: n.by, anchor: n.anchor, at: n.at, replies: n.replies.map(strip) });
  // по последнему отклику каждого человека
  const latest = (hs: Hit[]) => { const m = new Map<string, Hit>(); for (const h of hs.sort((x, y) => x.record.created_at.localeCompare(y.record.created_at))) m.set(anchorOf(h.claims, h.author), h); return [...m.entries()]; };
  const reactions: Record<string, number> = {};
  for (const [, h] of latest(rs)) { const v = (h.record.body as { value: string }).value; reactions[v] = (reactions[v] ?? 0) + 1; }
  const checks = latest(ks).map(([anchor, h]) => { const b = h.record.body as { verdict: CheckVerdict; text: string; evidence: string[] }; return { verdict: b.verdict, text: b.text, evidence: b.evidence, by: who(h), anchor, at: h.record.created_at }; });
  return { comments: roots.map(strip), reactions, checks };
}
