// City transport at the passenger's agent (profile transit/v0, ADR 0114). The agent checks that the day's key is the one everybody has, keeps the blind
// tokens, shows one per ride, returns the rest at the end of the day and accepts only a bill it has worked out itself.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, commonArbiters, createEnvelope, HttpChannel, openDispute, openTokens, rememberKeySet, request, requestTokens, verifyEnvelope, type ArbiterFeeCap, type Did, type Fact, type HashId, type Json, type Quote, type Token, type TokenAnswer, type TokenRequest } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, PAYOUT, MT, RT, DEFAULT_FEE_CAP, billOf, dayOk, drawArbiter, transitPlan, type Closing, type Day, type TransitQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
/** state: free — not shown; shown — shown, but the gate did not open; rode — the gate opened. */
interface Kept { token: Token; state: 'free' | 'shown' | 'rode' }
interface MyDay { day: Day; url: string; network: Did; req?: TokenRequest; tokens?: Kept[]; expect?: number }

const file = (a: Agent) => join(a.dir, 'transit.json');
const all = (a: Agent): Record<string, MyDay> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) as Record<string, MyDay> : {};
const save = (a: Agent, id: string, d: MyDay) => writeFileSync(file(a), JSON.stringify({ ...all(a), [id]: d }) + '\n', { mode: 0o600 });
const dayOf = (a: Agent, id: string): MyDay => { const d = all(a)[id]; if (!d) throw new Error('no such day'); return d; };

/** Buy a day: the daily maximum is locked, the tokens are asked for as soon as the network of the city sees the payment. max — the most the person pays per day. */
export async function buyDay(agent: Agent, net: { did: Did; url: string }, o: { day: string; max: number; chain: ChainRef; arbiters: ArbiterChoice }): Promise<HashId> {
  const quote = await agent.deals.requestQuote(net.did, net.url, { day: o.day }), t = quote.terms as unknown as TransitQuoteTerms, d = t.day;
  if (d?.day !== o.day || !dayOk(d) || !(Date.parse(d.ends_at) < t.plan.return_by && t.plan.return_by < t.plan.bill_by)) throw new Error('the quote is for another day');
  if (d.day_max > o.max) throw new Error(`the daily maximum is ${d.day_max}, more than the person allows`);
  // the same key for everybody: the only record of this day in the city network's own journal
  const same = (await agent.readLog(net.did, { url: net.url })).records.filter(r => r.type === RT.day && r.visibility === 'public' && (r.body as { day?: unknown } | null)?.day === o.day);
  if (same.length !== 1 || JSON.stringify(sorted(same[0]!.body)) !== JSON.stringify(sorted(d))) throw new Error('the day in the quote is not the one published for everybody');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP, arbiter_quotes: Quote[] = [];
  for (const a of commonArbiters(t.arbiters, mine)) {
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a, o.arbiters.trusted.find(x => x.did === a)!.url, PROFILE, { amount: d.day_max, currency: d.currency })); } catch { /* did not answer — go on without it */ }
  }
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees: new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const)), seed: quote.id });
  if (!pick) throw new Error('no common arbiter has a suitable fee');
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const payer = agent.payer(), ref = `transit:${quote.id}`, aq = arbiter_quotes.find(q => q.issuer === pick)!, at = aq.terms as unknown as { deal_key: Did; pay_to: TransitQuoteTerms['pay_to'] }, arbUrl = o.arbiters.trusted.find(x => x.did === pick)!.url;
  const terms = { arbiter_url: arbUrl, arbiter_pool: mine, arbiter_quotes: arbiter_quotes as unknown as Json, arbiter_fee_cap: myCap as unknown as Json,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: d.currency, plan: transitPlan(t.plan), keys: { passenger: agent.dealKey(ref), network: t.deal_key, arbiter: at.deal_key }, pay_to: { passenger: payer.pay_to, network: t.pay_to, arbiter: at.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { passenger: agent.did, network: net.did, arbiter: pick }, terms, quotes: [quote, aq], urls: { [net.did]: net.url, [pick]: arbUrl } });
  if (!res.ok) throw new Error(`the network of the city did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  save(agent, res.id, { day: d, url: net.url, network: net.did });
  // its arbiter guarantee in the deal means it has seen the payment
  const seen = new Promise<void>(r => { const f = () => (agent.party!.deal(res.id)?.lines ?? []).some(l => l?.funder === 'network'); const off = agent.party!.on(e => { if (e.escrow === res.id && f()) { off(); r(); } }); });
  const f = await payer.fund(res.id, [{ cap: d.day_max, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the money was not locked: ${f.error}`);
  await seen;
  await getTokens(agent, res.id);
  return res.id;
}
const sorted = (x: unknown): unknown => Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, sorted(v)])) : x;
const ask = async (agent: Agent, d: MyDay, type: string, body: Json) => (await request(new HttpChannel(d.url), agent.keys, createEnvelope(agent.keys, { to: d.network, type, body }), type)).body;

/** Get the tokens of the day. The request is on disk before it is sent: after a break the same one goes again. */
export async function getTokens(agent: Agent, id: HashId) {
  let d = dayOf(agent, id);
  if (d.tokens) return;
  if (!d.req) save(agent, id, d = { ...d, req: requestTokens(d.day.rides) });
  const tokens = openTokens(d.req!, d.day.key, await ask(agent, d, MT.tokens, { agreement: id, blinded: d.req!.blinded }) as unknown as TokenAnswer);
  const { req: _, ...rest } = d;
  save(agent, id, { ...rest, tokens: tokens.map(token => ({ token, state: 'free' })) });
}
/** A ride: show the next token to the gate (over the near channel); it opened — the token is used, otherwise it will be returned in the evening. */
export async function ride(agent: Agent, id: HashId, gate: (day: string, t: Token) => Promise<{ open: boolean; reason?: string }>): Promise<{ open: boolean; reason?: string }> {
  const d = dayOf(agent, id), k = d.tokens?.find(x => x.state === 'free');
  if (!k) throw new Error('no tokens left for today');
  const mark = (state: Kept['state']) => { const now = dayOf(agent, id); now.tokens!.find(x => x.token.t === k.token.t)!.state = state; save(agent, id, now); };
  mark('shown');
  const r = await gate(d.day.day, k.token);
  if (r.open) mark('rode');
  return r;
}
export const spentToday = (agent: Agent, id: HashId) => { const d = dayOf(agent, id); return billOf(d.day, d.tokens!.filter(t => t.state === 'rode').length); };

const closing = new Map<string, Promise<Closing>>();
/** End of the day: return the unused tokens, work out the bill. The money moves on the bill's event (watchDays). */
export function closeDay(agent: Agent, id: HashId): Promise<Closing> {
  const p = closing.get(id) ?? close(agent, id).finally(() => closing.delete(id));
  closing.set(id, p);
  return p;
}
async function close(agent: Agent, id: HashId): Promise<Closing> {
  const d = dayOf(agent, id), rode = d.tokens?.filter(t => t.state === 'rode').length ?? 0, back = (d.tokens ?? []).filter(t => t.state !== 'rode');
  save(agent, id, { ...d, expect: billOf(d.day, rode) });
  const c = await ask(agent, d, MT.close, { agreement: id, tokens: back.map(t => t.token) } as unknown as Json) as unknown as Closing;
  // a token we showed in vain may have been used after all — if an operator's signed request says so
  const proven = back.filter(t => t.state === 'shown' && c.spent?.some(s => s.t === t.token.t && riddenAt(s, d, t.token.t))).length;
  if (proven) save(agent, id, { ...dayOf(agent, id), expect: billOf(d.day, rode + proven) });
  return c;
}
function riddenAt(s: Closing['spent'][number], d: MyDay, t: string): boolean {
  const raw = s.ride;
  try { rememberKeySet(s.keys); } catch { return false; }
  const e = raw as { from?: Did; type?: string; expires_at?: string; body?: { day?: string; token?: Token }; created_at?: string } | null;
  const v = verifyEnvelope(raw, { now: new Date(Date.parse(String(e?.created_at)) || 0) } as never);
  return v.ok && !!e?.from && d.day.operators.includes(e.from) && e.type === MT.ride && e.body?.day === d.day.day && e.body.token?.t === t;
}
export async function disputeDay(agent: Agent, id: HashId, reason: string) {
  const o = agent.deals.agreement(id)!.offer, t = o.terms as Record<string, Json>, arb = o.roles.arbiter!, f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: arbiterQuoteFee(o.quotes.find(q => q.issuer === arb)!), to: (t.payment as unknown as { pay_to: Record<string, TransitQuoteTerms['pay_to']> }).pay_to.arbiter! }], 'passenger');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

export type DayNotice = { id: HashId; kind: 'paid' | 'overcharge' | 'not_closed'; text: string };
const MAX_DELAY = 2 ** 31 - 1;
/** The end of the day by itself: one trigger returns the tokens; a bill equal to our own is accepted at once, another one is disputed. */
export function watchDays(agent: Agent, tell: (n: DayNotice) => void, o: { dispute?: (id: HashId, reason: string) => Promise<unknown> } = {}): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>(), answered = new Set<string>();
  const arm = (id: HashId, end: number) => { const left = end - Date.now(); clearTimeout(timers.get(id)); timers.set(id, setTimeout(() => left > MAX_DELAY ? arm(id, end) : void (dayOf(agent, id).expect === undefined ? closeDay(agent, id) : Promise.resolve()).catch(e => tell({ id, kind: 'not_closed', text: (e as Error).message })), Math.max(0, Math.min(left, MAX_DELAY)))); };
  const off = agent.onDeals((e: DealEvent) => {
    const id = e.escrow as HashId, d = all(agent)[id];
    if (!d) return;
    if (e.kind === 'closed') { clearTimeout(timers.get(id)); timers.delete(id); return; }
    if (e.kind === 'opened') arm(id, Date.parse(d.day.ends_at));
    const f = e.kind === 'fact' ? e.change.fact as unknown as Fact : null;
    if (f?.event !== 'billed' || f.role !== 'network' || answered.has(id)) return;
    answered.add(id);
    // the bill may come before the answer to our own request: the answer has the grounds for it
    const mine = closing.get(id);
    void (mine ? mine.catch(() => null) : Promise.resolve()).then(() => check(id, f));
  }, { replay: true });
  const check = (id: HashId, f: Fact) => {
    const now = dayOf(agent, id), fee = agent.party!.amount(String((f.data as { fee?: unknown }).fee))?.value, 
      // we returned nothing by the deadline (the phone was off) — all the tokens count as used
      want = now.expect ?? billOf(now.day, now.tokens ? now.day.rides : 0);
    if (fee !== undefined && fee <= want) void agent.deals.fact(id, 'accepted').then(r => { if (r.ok) tell({ id, kind: 'paid', text: `transport on ${now.day.day}: ${fee}` }); });
    else { const reason = `the bill is ${fee}, by the tokens it is ${want}`; void (o.dispute ?? ((i, r) => disputeDay(agent, i, r)))(id, reason).then(() => tell({ id, kind: 'overcharge', text: reason }), err => tell({ id, kind: 'overcharge', text: `${reason}; the dispute was not opened: ${(err as Error).message}` })); }
  };
  return () => { off(); for (const t of timers.values()) clearTimeout(t); };
}
