// News for a person's agent (ADR 0020). The feed is assembled by the agent, not by a platform:
//   — sources: the own node list (newsroom journals, a direct subscription, the agent itself verifies the passport);
//   — topics: a query subscription at indexers, so a new record matching the query arrives the moment it is accepted;
//   — one event from different sources is one card; independent confirmations are counted by anchors, a retelling
//     (a fact based on someone else's fact) is not independent;
//   — edit history comes from the source's journal, responses from the core's standard response schema.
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

/** What the person is interested in. near — the location of the record itself (on: 'record'). */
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

/** Find facts or stories at all news indexers and in own sources. */
export async function searchNews(a: Agent, i: Interest, type: typeof FACT | typeof STORY = FACT): Promise<Hit[]> {
  return (await a.searchEverywhere(template(i, type))).hits;
}

/** Subscribe to a source by link: organization passport, the whole journal, after that by subscription. */
export const followSource = (a: Agent, url: string) => a.nodes.add(url);

export interface NewsWatch { close(): void; ready: Promise<void> }
/**
 * Subscribe to a topic: a query subscription at every news indexer; for own sources, by their journals.
 * onHit receives each new record matching the interest once. The agent verifies records itself: the signature and that they match the query.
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
    const sub = subscribeStream(ix.url, a.keys, ix.did, MT_INDEXER_QUERY_WATCH, b.query as unknown as Json, { keep: true, onEvent: env => {
      if (env.type !== MT_INDEXER_QUERY_MATCH) return;
      const v = verifyQueryMatch(env.body, { query: b.query, schema: b.schema.body });
      if (v.ok) emit({ ...v.hit, indexer: ix.did, schema: b.schema });
    } });
    closers.push(() => sub.close());
    ready.push(sub.ready);
  }
  // own sources: on every journal change, the same matching, and what is new goes on
  for (const h of a.nodes.search(t, a.did)?.hits ?? []) seen.add(h.id);
  closers.push(a.nodes.onChange(() => { for (const h of a.nodes.search(t, a.did)?.hits ?? []) emit(h); }));
  return { close: () => closers.forEach(c => c()), ready: Promise.all(ready).then(() => {}) };
}

// ---------- events ----------

export interface EventCard {
  kind: string; what: string; happened_at: string; place: string | null; zone: Geo | null;
  facts: Hit[];
  /** Anchors of sources with reports of their own (not a retelling). */
  sources: string[];
  independent: number;
  /** How many reports retell someone else's fact. */
  retold: number;
  /** How many facts are backed by a verified capture proof near the place and time of the fact (see capturesOf). */
  captured: number;
}

/**
 * Merge facts about one event: the same kind, time within the window, a place nearby (or the same place name if there are
 * no coordinates). Independent means different anchors (two accounts of one newsroom are one source); a retelling does not count.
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

// ---------- edit history ----------

export interface Version { seq: number; at: string; status: string; text: string; note: string | null }
/** All versions of a record (same code) from the source's journal: an edit cannot be hidden, the old version stays. */
export async function history(a: Agent, h: Hit): Promise<Version[]> {
  const code = (h.record.body as { code: string }).code;
  let recs: SignedRecord[] = [h.record];
  if (h.url) { try { recs = (await fetchLog(new HttpChannel(h.url), a.keys, h.author)).records; } catch { /* the source is unavailable — only what we have */ } }
  return recs.filter(r => r.type === h.record.type && r.schema === h.record.schema && (r.body as { code?: string }).code === code).map(r => {
    const b = r.body as unknown as Fact & Story;
    return { seq: r.seq, at: r.created_at, status: b.status, text: b.what ?? b.title, note: b.note ?? null };
  });
}

// ---------- responses ----------

export type ResponseInput =
  | { kind: 'comment'; text: string; parent?: RecordId }
  | { kind: 'reaction'; value: string }
  | { kind: 'check'; verdict: CheckVerdict; text: string; evidence: string[] };

/** Respond to a record: the response goes into the person's journal; the news indexer accepts it by its own rules. */
export async function respond(a: Agent, h: Hit, x: ResponseInput, o: { publicUrl: string; indexer?: Did }) {
  const ix = o.indexer ?? (newsIndexers(a).find(i => i.did === h.indexer) ?? newsIndexers(a)[0])?.did;
  if (!ix) throw new Error('no news indexer is connected');
  const about = { about: h.id, about_author: h.author };
  const [type, body] = x.kind === 'comment' ? [RT_COMMENT, { ...about, text: x.text, ...(x.parent ? { parent: x.parent } : {}) }]
    : x.kind === 'reaction' ? [RT_REACTION, { ...about, value: x.value }]
    : [RT_CHECK, { ...about, verdict: x.verdict, text: x.text, evidence: x.evidence }];
  return a.publishTo(ix, RESPONSES_SCHEMA_NAME, type, body as unknown as Json, { publicUrl: o.publicUrl, disclose: PERSON_DISCLOSE });
}

/** from_source — written by the author of the record (a reply from the newsroom). */
export interface CommentNode { id: RecordId; text: string; by: string; anchor: string; at: string; from_source: boolean; replies: CommentNode[] }
export interface Discussion {
  comments: CommentNode[];
  /** Reactions: how many different people (anchors). */
  reactions: Record<string, number>;
  checks: { verdict: CheckVerdict; text: string; evidence: string[]; by: string; anchor: string; at: string }[];
}

/** Who: the organization name, otherwise "person" (the name is not visible, only the anchor). */
export const who = (h: Hit) => typeof h.claims.legal_name === 'string' ? h.claims.legal_name : h.claims.organization ? 'organization' : 'person';

/** Discussion of a record at all indexers that have the response schema: comment tree, reactions by person, checks. */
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
  // by the latest response of each person
  const latest = (hs: Hit[]) => { const m = new Map<string, Hit>(); for (const h of hs.sort((x, y) => x.record.created_at.localeCompare(y.record.created_at))) m.set(anchorOf(h.claims, h.author), h); return [...m.entries()]; };
  const reactions: Record<string, number> = {};
  for (const [, h] of latest(rs)) { const v = (h.record.body as { value: string }).value; reactions[v] = (reactions[v] ?? 0) + 1; }
  const checks = latest(ks).map(([anchor, h]) => { const b = h.record.body as { verdict: CheckVerdict; text: string; evidence: string[] }; return { verdict: b.verdict, text: b.text, evidence: b.evidence, by: who(h), anchor, at: h.record.created_at }; });
  return { comments: roots.map(strip), reactions, checks };
}

// ---------- eyewitness ----------

/** Report a fact from the scene as an eyewitness: a place and at least one piece of evidence (image hash). The record goes into the person's journal. */
export async function reportFact(a: Agent, f: Omit<Fact, 'status' | 'happened_at'> & { happened_at?: string }, o: { publicUrl: string; indexer?: Did }) {
  const ix = o.indexer ?? newsIndexers(a)[0]?.did;
  if (!ix) throw new Error('no news indexer is connected');
  const body: Fact = { ...f, happened_at: f.happened_at ?? new Date().toISOString(), status: 'published' };
  return a.publishTo(ix, SCHEMA, FACT, body as unknown as Json, { publicUrl: o.publicUrl, disclose: PERSON_DISCLOSE });
}

// ---------- capture proofs ----------

export interface CaptureCheck {
  ok: boolean; errors: string[];
  device: Did | null; maker: string | null; model: string | null; taken_at: string | null;
  /** Distance from the place of capture to the place of the fact, m (null — one of them has no place). */
  distance_m: number | null;
  /** Verified, captured nearby (radius_m) and within the window around the time of the fact. */
  matches: boolean;
}
/**
 * Capture proofs of a fact, checked against the agent's own trust view (the maker is accredited by those the person trusts;
 * the device credential is not revoked). The indexer checks them too, but the agent does not have to take its word for it.
 */
export async function capturesOf(a: Agent, h: Hit, o: { radius_m?: number; window_ms?: number } = {}): Promise<CaptureCheck[]> {
  const f = h.record.body as unknown as Fact;
  if (!f.captures?.length) return [];
  const view = (await a.trust()).view;
  const rad = o.radius_m ?? 1_000, win = o.window_ms ?? 3 * 3_600_000;
  return f.captures.map(t => {
    const c = parseCaptureToken(t);
    if (!c) return { ok: false, errors: ['not a capture proof'], device: null, maker: null, model: null, taken_at: null, distance_m: null, matches: false };
    const v = verifyCapture(c, view);
    const distance_m = c.zone && f.zone ? Math.round(distanceM(c.zone, f.zone)) : null;
    const inTime = Math.abs(Date.parse(c.taken_at) - Date.parse(f.happened_at)) <= win;
    const listed = (f.evidence ?? []).includes(c.hash);
    const claims = v.ok ? v.claims : {};
    return { ok: v.ok, errors: v.ok ? [] : v.errors, device: c.device, maker: typeof claims.maker === 'string' ? claims.maker : null, model: typeof claims.model === 'string' ? claims.model : null,
      taken_at: c.taken_at, distance_m, matches: v.ok && listed && inTime && distance_m !== null && distance_m <= rad };
  });
}

// ---------- witness bond and complaints ----------

const bondFile = (a: Agent) => join(a.dir, 'news-bonds.json');
const bonds = (a: Agent): (Bond & { indexer: Did })[] => existsSync(bondFile(a)) ? JSON.parse(readFileSync(bondFile(a), 'utf8')) : [];
/** An active witness bond at the indexer (its term has not ended). */
export const activeBond = (a: Agent, indexer?: Did) => bonds(a).filter(b => (!indexer || b.indexer === indexer) && Date.parse(b.until) > Date.now()).at(-1) ?? null;
/**
 * Put up a witness bond at a news indexer: with it the limit on facts is higher. The bond returns by itself on time; it can be lost
 * only if someone complained about a fact, the indexer opened a dispute and the arbiter ruled that the fact is false.
 */
export async function witnessBond(a: Agent, o: { chain: ChainRef; indexer?: Did; maxDeposit?: number }): Promise<Bond & { indexer: Did }> {
  const ix = newsIndexers(a).find(i => !o.indexer || i.did === o.indexer);
  if (!ix) throw new Error('no news indexer is connected');
  const b = await postBond(a, { did: ix.did, url: ix.url }, { witness: true }, { chain: o.chain, ...(o.maxDeposit !== undefined ? { maxDeposit: o.maxDeposit } : {}) });
  const x = { ...b, indexer: ix.did };
  writeFileSync(bondFile(a), JSON.stringify([...bonds(a), x], null, 2));
  return x;
}
/** Complain to the news indexer about a record (for example, an eyewitness's false fact). The indexer opens the dispute. */
export async function complainNews(a: Agent, h: Hit, c: { text: string; evidence: string[] }): Promise<Complaint> {
  const ix = newsIndexers(a).find(i => i.did === h.indexer) ?? newsIndexers(a)[0];
  if (!ix) throw new Error('no news indexer is connected');
  return complain(a, { did: ix.did, url: ix.url }, { about: h.id, ...c });
}

// ---------- translations ----------

/** Translations of a record at news indexers: whoever translated it signed it. lang — only into this language. */
export async function translations(a: Agent, id: RecordId, lang?: string): Promise<{ hit: Hit; t: Translation }[]> {
  const f: Filter[] = [{ path: 'of', op: 'eq', value: id }, ...(lang ? [{ path: 'lang', op: 'eq' as const, value: lang }] : [])];
  return (await a.searchEverywhere({ schema: SCHEMA, type: TRANSLATION, filters: f })).hits.map(h => ({ hit: h, t: h.record.body as unknown as Translation }));
}

// ---------- paid stories: the agent pays by itself within the person's rule ----------

export interface Money { amount: number; currency: string }
/** The person's rule: how much per month and per story the agent may spend on news without asking. */
export interface NewsBudget { monthly: Money; per_item: Money }
interface Spent { at: string; amount: number; currency: string; code: string; source: Did }
const budgetFile = (a: Agent) => join(a.dir, 'news-budget.json');
const readBudget = (a: Agent): { rule: NewsBudget | null; spent: Spent[] } => existsSync(budgetFile(a)) ? JSON.parse(readFileSync(budgetFile(a), 'utf8')) : { rule: null, spent: [] };
export function setBudget(a: Agent, rule: NewsBudget | null) { writeFileSync(budgetFile(a), JSON.stringify({ ...readBudget(a), rule }, null, 2)); }
export function budget(a: Agent): { rule: NewsBudget | null; spent_this_month: Money | null } {
  const b = readBudget(a), m = new Date().toISOString().slice(0, 7);
  return { rule: b.rule, spent_this_month: b.rule ? { amount: b.spent.filter(s => s.at.startsWith(m) && s.currency === b.rule!.monthly.currency).reduce((n, s) => n + s.amount, 0), currency: b.rule.monthly.currency } : null };
}
/** Why the agent cannot buy by itself (null — it can). */
export function overBudget(a: Agent, price: Money): string | null {
  const { rule, spent_this_month } = budget(a);
  if (!rule) return 'the person has not set a news budget';
  if (price.currency !== rule.per_item.currency || price.currency !== rule.monthly.currency) return `the price is in ${price.currency}, the budget is in ${rule.monthly.currency}`;
  if (price.amount > rule.per_item.amount) return `more than ${rule.per_item.amount / 100} ${rule.per_item.currency} per story`;
  if (spent_this_month!.amount + price.amount > rule.monthly.amount) return `the monthly budget of ${rule.monthly.amount / 100} ${rule.monthly.currency} would run out`;
  return null;
}

export class NeedsConsent extends Error { constructor(readonly price: Money, readonly reason: string) { super(`the person's consent is required: ${reason}`); } }

/**
 * Full text of a story. A free one as is. A paid one: already bought — with a holder proof; not bought — the agent buys it itself
 * if the price is within the budget (consent: true — the person agreed to this purchase beyond the rule), otherwise NeedsConsent.
 */
export async function readStory(a: Agent, h: Hit, o: { chain: ChainRef; consent?: boolean }): Promise<{ text: string; bought: Money | null }> {
  const s = h.record.body as unknown as Story;
  if (!s.price) return { text: s.text, bought: null };
  if (!h.url) throw new Error("the source's address is unknown");
  const svc = { did: h.author, url: h.url };
  const owned = a.documents.list(ACCESS_TYPE).some(d => fieldsOf(d).item === s.code);
  if (owned) { try { return { text: (await play(a, svc, s.code)).content, bought: null }; } catch { /* the access is not from this source — buy */ } }
  const why = overBudget(a, s.price);
  if (why && !o.consent) throw new NeedsConsent(s.price, why);
  const r = await purchase(a, svc, { item: s.code }, { chain: o.chain, maxPrice: s.price.amount });
  const b = readBudget(a);
  b.spent.push({ at: new Date().toISOString(), amount: r.price.amount, currency: r.price.currency, code: s.code, source: h.author });
  writeFileSync(budgetFile(a), JSON.stringify(b, null, 2));
  return { text: (await play(a, svc, s.code)).content, bought: r.price };
}

// ---------- checks on records and trusted checkers ----------

/** Checks for many records at once (one request per indexer). trusted — anchors of the checkers the person trusts. */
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
