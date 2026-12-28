// Looking for work at a job board (ADR 0126): vacancies — a search and a live subscription; a card about oneself — anonymous, from a one-time key;
// invitations from employers. An answer to an invitation is an ordinary application (candidate.ts). The current employer learns nothing: neither the
// board nor another employer sees who the card belongs to, and invitations from employers on the block list are dropped here, silently.
import { join } from 'node:path';
import { createEnvelope, fetchLog, HttpChannel, MT_INDEXER_QUERY_MATCH, MT_INDEXER_QUERY_WATCH, openTokens, readJson, request, requestTokens, selectDisclosures, subscribeStream, unseal, verifyQueryMatch, writeJson,
  type Did, type Filter, type Json, type KeyPair, type RecordId, type Token, type TokenAnswer, type TokenRequest } from 'accord-core';
import type { Agent, Hit, QueryTemplate } from '../../src/index.ts';
import { applyTo, showDocument, type Place } from './candidate.ts';
import { JOBS_SCHEMA, MT_JOBS as MT, RT_JOB_RULES, RT_VACANCY, cardChallenge, cardErrors, inviteOk, roundZone, signCard, type Employment, type Geo, type Invite, type JobCard, type JobRules, type Money, type ShownDocument, type SignedCard, type Vacancy } from './profile.ts';

// ---------- vacancies ----------

/** salary_from — not less than this (vacancies state "from", so a lower one may still pay more). */
export interface JobWish { text?: string; field?: string; employment?: Employment; remote?: boolean; salary_from?: Money; near?: Geo & { radius_m: number } }
export function jobQuery(w: JobWish): QueryTemplate {
  const f: Filter[] = [{ path: 'status', op: 'eq', value: 'active' }];
  if (w.field) f.push({ path: 'field', op: 'eq', value: w.field });
  if (w.employment) f.push({ path: 'employment', op: 'eq', value: w.employment });
  if (w.remote !== undefined) f.push({ path: 'remote', op: 'eq', value: w.remote });
  if (w.salary_from) f.push({ path: 'salary_from', op: 'range', min: w.salary_from.amount, currency: w.salary_from.currency });
  return { schema: JOBS_SCHEMA, type: RT_VACANCY, filters: f, ...(w.text ? { text: w.text } : {}), ...(w.near ? { near: { ...w.near, on: 'record' as const } } : {}) };
}
export const vacancyOf = (h: Hit) => h.record.body as unknown as Vacancy;
export const employerOf = (h: Hit): Place & { name: string } => { if (!h.url) throw new Error('the employer has no address'); return { did: h.author, url: h.url, name: String(h.claims.legal_name ?? h.author) }; };
export const findJobs = async (agent: Agent, w: JobWish): Promise<Hit[]> => (await agent.searchEverywhere(jobQuery(w))).hits;

/** New vacancies that fit, the moment a board accepts them. The subscription goes from a one-time key: a board does not learn who is looking for work. */
export function watchJobs(agent: Agent, w: JobWish, onHit: (h: Hit) => void): { close(): void; ready: Promise<void> } {
  const t = jobQuery(w), seen = new Set<RecordId>(), subs = agent.indexers().flatMap(ix => {
    const b = agent.bind(ix.did, t);
    return b ? [subscribeStream(ix.url, agent.party!.dealKey(`jobs:watch:${ix.did}`), ix.did, MT_INDEXER_QUERY_WATCH, b.query as unknown as Json, { keep: true, onEvent: env => {
      if (env.type !== MT_INDEXER_QUERY_MATCH) return;
      const v = verifyQueryMatch(env.body, { query: b.query, schema: b.schema.body });
      if (v.ok && !seen.has(v.hit.id)) { seen.add(v.hit.id); onHit({ ...v.hit, indexer: ix.did, schema: b.schema }); }
    } })] : [];
  });
  return { close: () => subs.forEach(s => s.close()), ready: Promise.all(subs.map(s => s.ready)).then(() => {}) };
}

// ---------- the card ----------

/** documents — which documents to show and which fields: a fresh copy goes on the card. */
export interface MyCard { ref: string; did: Did; board: Place; card: JobCard; documents: ShownDocument[]; until: string; down?: string }
interface State { cards: MyCard[]; blocked: Did[]; tokens: Record<string, { period: number; request?: TokenRequest; left?: Token[] }> }
const file = (a: Agent) => join(a.dir, 'jobs.json');
const load = (a: Agent): State => readJson<State>(file(a), { cards: [], blocked: [], tokens: {} });
const change = <T>(a: Agent, f: (s: State) => T): T => { const s = load(a), r = f(s); writeJson(file(a), s); return r; };
const ask = async (k: KeyPair, b: Place, type: string, body: Json) => (await request(new HttpChannel(b.url), k, createEnvelope(k, { to: b.did, type, body }), type)).body;

/** The rules of the current period — as published in the board's journal, the same for everybody: two records for one period would mean a marked key. */
export async function jobRules(agent: Agent, board: Place): Promise<JobRules> {
  const said = await ask(agent.keys, board, MT.rules, {}) as unknown as JobRules;
  const of = (await fetchLog(new HttpChannel(board.url), agent.keys, board.did)).records.filter(r => r.type === RT_JOB_RULES).map(r => r.body as unknown as JobRules).filter(r => r.period === said.period);
  if (of.length !== 1 || of[0]!.key !== said.key) throw new Error('the board has not published one key for the period — it could mark people');
  return of[0]!;
}
/** One token: from the stock, otherwise a batch for the period. The person shows the passport only here; the tokens are blind. */
async function takeToken(agent: Agent, board: Place, rules: JobRules): Promise<{ period: number; token: Token }> {
  let st = load(agent).tokens[board.did];
  if (!st?.left?.length || st.period < rules.period - 1) {
    const c = agent.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('there is no passport');
    // the request is kept before it is sent: if the answer is lost, the same request gets the same answer
    const request = st?.request && st.period === rules.period && !st.left ? st.request : requestTokens(rules.cards);
    if (!st?.left || st.period !== rules.period) change(agent, s => { s.tokens[board.did] = { period: rules.period, request }; });
    const r = await ask(agent.keys, board, MT.tokens, { passport: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) }, blinded: request.blinded } as unknown as Json) as unknown as { period: number; answer: TokenAnswer };
    if (r.period !== rules.period) throw new Error('the period has just changed — try again');
    st = { period: r.period, left: openTokens(request, rules.key, r.answer) };
  }
  const token = st.left![0]!, period = st.period;
  change(agent, s => { s.tokens[board.did] = { period, left: st!.left!.slice(1) }; });
  return { period, token };
}
const cardKey = (agent: Agent, ref: string) => { if (!agent.party) throw new Error('the agent is not connected to the Accord Network'); return agent.party.dealKey(ref); };
const mine = (agent: Agent, did: Did) => { const c = load(agent).cards.find(x => x.did === did); if (!c) throw new Error('there is no such card of ours'); return c; };
export const myCards = (agent: Agent): MyCard[] => load(agent).cards;

async function put(agent: Agent, c: MyCard, token?: { period: number; token: Token }) {
  const errs = cardErrors(c.card);
  if (errs.length) throw new Error(errs.join('; '));
  const k = cardKey(agent, c.ref), signed: SignedCard = signCard(k, { board: c.board.did, card: c.card, documents: c.documents, at: new Date().toISOString(), until: c.until });
  await ask(k, c.board, MT.place, { card: signed, ...(token ? { token } : {}) } as unknown as Json);
}
const area = (c: JobCard): JobCard => ({ ...c, ...(c.zone ? { zone: roundZone(c.zone) } : {}) });
/** Place a card. The exact place is rounded to an area here, before it leaves the device. */
export async function placeCard(agent: Agent, board: Place, card: JobCard, o: { documents?: { type: string; fields: string[] }[]; ttl_ms?: number } = {}): Promise<MyCard> {
  const body = area(card), errs = cardErrors(body);
  if (errs.length) throw new Error(errs.join('; '));
  const rules = await jobRules(agent, board), token = await takeToken(agent, board, rules);
  const ref = `job-card:${crypto.randomUUID()}`, k = cardKey(agent, ref), documents: ShownDocument[] = [];
  try {
    for (const d of o.documents ?? []) documents.push(await showDocument(agent, d.type, d.fields, board.did, cardChallenge(k.did)));
    const c: MyCard = { ref, did: k.did, board: { did: board.did, url: board.url }, card: body, documents, until: new Date(Date.now() + Math.min(o.ttl_ms ?? rules.card_ms, rules.card_ms)).toISOString() };
    await put(agent, c, token);
    change(agent, s => { s.cards.push(c); });
    return c;
  } catch (e) {
    // refused — the token is not spent; used already (the answer to an earlier attempt was lost) — it is gone
    if (!/already been used/.test((e as Error).message)) change(agent, s => { s.tokens[board.did]?.left?.unshift(token.token); });
    throw e;
  }
}
/** Change what is written; the term and the key stay. A card the board has taken down comes back without the revoked document (documents). */
export async function updateCard(agent: Agent, did: Did, card: JobCard, o: { documents?: { type: string; fields: string[] }[] } = {}) {
  const old = mine(agent, did), documents: ShownDocument[] = o.documents ? [] : old.documents;
  for (const d of o.documents ?? []) documents.push(await showDocument(agent, d.type, d.fields, old.board.did, cardChallenge(did)));
  const { down: _d, ...rest } = old, c: MyCard = { ...rest, card: area(card), documents };
  await put(agent, c);
  change(agent, s => { s.cards = s.cards.map(x => x.did === did ? c : x); });
  return c;
}
export async function withdrawCard(agent: Agent, did: Did) {
  const c = mine(agent, did);
  await ask(cardKey(agent, c.ref), c.board, MT.withdraw, {});
  change(agent, s => { s.cards = s.cards.filter(x => x.did !== did); });
}

// ---------- invitations ----------

/** Employers we do not want to hear from (for example, the present one). The list stays here: telling the board would give the person away. */
export const blockEmployer = (agent: Agent, did: Did) => change(agent, s => { if (!s.blocked.includes(did)) s.blocked.push(did); });
export interface Invitation { id: string; card: Did; employer: Place & { name: string }; vacancy: Vacancy; text?: string; at: string }

/** Invitations to our cards: those that waited and new ones at once. Only for a real open vacancy of this very employer from the catalog. */
export function watchInvitations(agent: Agent, on: { invited: (i: Invitation) => void; down?: (card: Did, reason: string) => void }): { close(): void; ready: Promise<void> } {
  const seen = new Set<string>();
  const subs = load(agent).cards.filter(c => Date.parse(c.until) > Date.now()).map(c => {
    const k = cardKey(agent, c.ref);
    const open = async (id: string, sealed: unknown) => {
      const i = await unseal(sealed as never, k) as unknown as Invite;
      if (!inviteOk(i, c.did) || load(agent).blocked.includes(i.employer)) return;
      const t = jobQuery({}), hit = (await agent.searchEverywhere({ ...t, filters: [...t.filters!, { path: 'code', op: 'eq', value: i.vacancy }] })).hits.find(h => h.author === i.employer);
      if (hit) on.invited({ id, card: c.did, employer: employerOf(hit), vacancy: vacancyOf(hit), ...(i.text ? { text: i.text } : {}), at: i.at });
    };
    return subscribeStream(c.board.url, k, c.board.did, MT.inbox, {}, { keep: true, onEvent: env => {
      const b = env.body as { id?: string; sealed?: unknown; reason?: string };
      if (env.type === MT.invited && b.id && !seen.has(b.id)) { seen.add(b.id); void open(b.id, b.sealed).catch(() => { seen.delete(b.id!); }); }
      if (env.type === MT.down) { change(agent, s => { for (const x of s.cards) if (x.did === c.did) x.down = String(b.reason); }); on.down?.(c.did, String(b.reason)); }
    } });
  });
  return { close: () => subs.forEach(s => s.close()), ready: Promise.all(subs.map(s => s.ready)).then(() => {}) };
}
/** Answer: an application with the documents of the vacancy; the employer sees which card it is from. The name — only when signing the contract. */
export const answerInvitation = (agent: Agent, i: Invitation) => applyTo(agent, i.employer, i.vacancy, { card: cardKey(agent, mine(agent, i.card).ref) });
