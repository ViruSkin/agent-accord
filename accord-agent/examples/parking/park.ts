// Парковка у агента водителя (профиль parking/v0, ADR 0109): котировка с тарифом, предел на весь срок — в эскроу, въезд
// и выезд — встречи у ворот. Счёт агент считает сам по тарифу из котировки и подтверждает только его; лишнее
// возвращается сразу. Выезд записан без подтверждения — агент сверяет счёт по событию и спорит, если он не тот.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, commonArbiters, request, createEnvelope, HttpChannel, openDispute, type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type Fact, type MeetingToken, type ProximityLink } from 'accord-core';
import { sumOpens, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, parkingPlan, drawArbiter, capOf, feeOf, markHash, type Mark, type QuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface Checked {
  parking: Did; url: string; quote: Quote; terms: QuoteTerms;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}
/** Арбитр — жребием из общих, по котировкам всех. */
async function withArbiter(agent: Agent, parking: { did: Did; url: string }, quote: Quote, choice: ArbiterChoice): Promise<Checked> {
  const t = quote.terms as unknown as QuoteTerms, mine = choice.trusted.map(a => a.did), myCap = choice.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = choice.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: t.cap, currency: t.tariff.currency })); } catch { /* арбитр не ответил — без него */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('нет общего арбитра с подходящей платой');
  return { parking: parking.did, url: parking.url, quote, terms: t,
    arbiter: { did: pick, url: choice.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! }, arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}
async function conclude(agent: Agent, c: Checked, chain: ChainRef, cap: number, currency: string, extra: Record<string, Json>): Promise<HashId> {
  await agent.connectChain({ url: chain.url, chain: chain.chain });
  const ref = `parking:${c.quote.id}`, at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: QuoteTerms['pay_to'] };
  const terms = { ...extra, parking_url: c.url, arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency, plan: parkingPlan(c.terms.plan),
      keys: { driver: agent.dealKey(ref), parking: c.terms.deal_key, arbiter: at.deal_key }, pay_to: { driver: agent.payTo(), parking: c.terms.pay_to, arbiter: at.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { driver: agent.did, parking: c.parking, arbiter: c.arbiter.did }, terms, quotes: [c.quote, c.arbiter.quote], urls: { [c.parking]: c.url, [c.arbiter.did]: c.arbiter.url } });
  if (!res.ok) throw new Error(`парковка не согласилась: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap, to: c.terms.pay_to }]);
  if (!f.ok) throw new Error(`деньги не заблокированы: ${f.error}`);
  return res.id;
}
const termsOf = (agent: Agent, id: HashId) => {
  const o = agent.deals.agreement(id)?.offer;
  if (!o || o.profile !== PROFILE) throw new Error('нет такой сделки');
  return { offer: o, parking: o.roles.parking!, url: String((o.terms as Record<string, Json>).parking_url), terms: o.quotes.find(q => q.issuer === o.roles.parking)!.terms as unknown as QuoteTerms };
};
async function ask<T>(agent: Agent, id: HashId, type: string): Promise<T> {
  const d = termsOf(agent, id);
  return (await request(new HttpChannel(d.url), agent.keys, createEnvelope(agent.keys, { to: d.parking, type, body: { agreement: id } }), type)).body as unknown as T;
}
const factOf = (agent: Agent, id: HashId, event: string, role: string) => (agent.party?.deal(id)?.facts ?? []).find(f => f.event === event && f.role === role);

/** Часы ворот и телефона могут немного расходиться; больше — отметка не о нынешнем въезде или выезде. */
const CLOCK_MS = 60_000;

/** Котировка: тариф, на сколько можно встать; stay — на сколько собирается человек, max — дороже он не готов. */
export async function quoteParking(agent: Agent, parking: { did: Did; url: string }, o: { lot: string; stay_ms: number; max: number; arbiters: ArbiterChoice }): Promise<Checked & { expected: number }> {
  const quote = await agent.deals.requestQuote(parking.did, parking.url, { lot: o.lot });
  const t = quote.terms as unknown as QuoteTerms, f = t.tariff;
  if (t.lot !== o.lot) throw new Error('котировка — на другую парковку');
  if (![f.free_ms, f.per_step, f.day_max].every(x => Number.isSafeInteger(x) && x >= 0) || ![f.step_ms, f.day_ms].every(x => Number.isSafeInteger(x) && x > 0)) throw new Error('тариф: поля');
  if (t.cap !== capOf(f, t.plan.max_ms)) throw new Error('предел — не по тарифу');
  if (o.stay_ms > t.plan.max_ms) throw new Error('столько здесь стоять нельзя');
  const expected = feeOf(f, o.stay_ms);
  if (expected > o.max) throw new Error(`стоянка обойдётся в ${expected} — дороже, чем готов человек`);
  return { ...await withArbiter(agent, parking, quote, o.arbiters), expected };
}
/** Занять место: предел — в эскроу. Не приехал к сроку или передумал — всё назад. */
export const bookParking = (agent: Agent, c: Checked, o: { chain: ChainRef }) => conclude(agent, c, o.chain, c.terms.cap, c.terms.tariff.currency, { lot: c.terms.lot });

/** Время нашего въезда — из отметки, которую подтвердили мы сами (на диске: стоянка переживает перезапуск агента). */
const file = (a: Agent) => join(a.dir, 'parking.json');
const entries = (a: Agent): Record<string, string> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const since = (agent: Agent, id: HashId): string | undefined => entries(agent)[id];

/** Проверить отметку до подтверждения: та парковка, время — сейчас; на выезде — наш въезд и счёт по тарифу, и в сеть уйдёт он же. */
export function checkMark(agent: Agent, id: HashId, m: Mark, kind: Mark['kind'], now = Date.now()) {
  const { terms } = termsOf(agent, id);
  if (m.kind !== kind || m.lot !== terms.lot) throw new Error('отметка — не та');
  if (!(Math.abs(Date.parse(m.at) - now) <= CLOCK_MS)) throw new Error('отметка — не с нынешним временем');
  if (kind === 'entry') return;
  if (m.since !== since(agent, id)) throw new Error('в отметке не наше время въезда');
  const want = Math.min(terms.cap, feeOf(terms.tariff, Date.parse(m.at) - Date.parse(m.since!)));
  if (m.fee !== want) throw new Error(`счёт не сходится: ${m.fee}, по тарифу ${want}`);
  if (!sumOpens(m.sum, want)) throw new Error('в сеть уйдёт не та сумма, что в счёте');
}
/** У ворот: устройство само проверяет отметку и подтверждает встречу под неё. */
export async function atGate(agent: Agent, id: HashId, kind: Mark['kind'], link: ProximityLink): Promise<MeetingToken | null> {
  let good: Mark | null = null, why: Error | null = null;
  const token = await agent.answerMeeting(link, async q => {
    if (q.escrow !== id || q.peerRole !== 'parking') return false;
    try { const { mark } = await ask<{ mark: Mark | null }>(agent, id, MT.mark); if (!mark) throw new Error('ворота не дали отметку'); checkMark(agent, id, mark, kind); if (markHash(mark) !== q.about) throw new Error('ворота просят подписать другую отметку'); good = mark; return true; } catch (e) { why = e as Error; return false; }
  });
  if (!token) throw why ?? new Error('встреча у ворот не состоялась');
  if (kind === 'entry') writeFileSync(file(agent), JSON.stringify({ ...entries(agent), [id]: (good as unknown as Mark).at }, null, 2) + '\n');
  return token;
}

/** Спор — к арбитру: факт «спор» останавливает выплаты, залог — плата арбитру (платит проигравший), заявление. */
export async function disputeParking(agent: Agent, id: HashId, reason: string) {
  const { offer } = termsOf(agent, id), t = offer.terms as Record<string, Json>, arb = offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: arbiterQuoteFee(q), to: (t.payment as unknown as { pay_to: Record<string, QuoteTerms['pay_to']> }).pay_to.arbiter! }], 'driver');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

export type ParkingNotice = { id: HashId; kind: 'left_unconfirmed' | 'overcharge' | 'limit_near'; reason: string };
const MAX_DELAY = 2 ** 31 - 1;
/**
 * Следить за стоянками по событиям сети. Выезд записан без нашего подтверждения — счёт сверяется сразу: по тарифу —
 * сказать человеку (он может возразить), не по тарифу — спор. Срок стоянки подходит к концу — разовый триггер за
 * warn_ms до него: простоял дольше — уйдёт весь предел.
 */
export function watchParking(agent: Agent, tell: (n: ParkingNotice) => void, o: { warn_ms: number }): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const drop = (id: string) => { clearTimeout(timers.get(id)); timers.delete(id); };
  const off = agent.party!.on((e: DealEvent) => {
    const id = e.escrow as HashId;
    if (agent.deals.agreement(id)?.offer.profile !== PROFILE) return;
    if (e.kind === 'closed') { drop(id); return; }
    const f = e.kind === 'fact' ? e.change.fact as unknown as Fact : null;
    if (f?.role !== 'parking') return;
    const { terms } = termsOf(agent, id);
    if (f.event === 'entered') {
      const end = (agent.party!.deal(id)?.funded_at ?? Date.now()) + terms.plan.hold_ms + terms.plan.max_ms;
      const arm = () => { const left = end - o.warn_ms - Date.now(); timers.set(id, setTimeout(() => left > MAX_DELAY ? arm() : tell({ id, kind: 'limit_near', reason: `стоянка оплачена до ${new Date(end).toISOString()}: выезжайте или спорьте` }), Math.max(0, Math.min(left, MAX_DELAY)))); };
      arm();
    }
    if (f.event !== 'left') return;
    drop(id);
    if ((f.data as { cosign?: unknown }).cosign !== undefined) return;
    const got = agent.party!.amount(String((f.data as { fee?: unknown }).fee))?.value;
    const wrong = (reason: string) => disputeParking(agent, id, reason).then(() => tell({ id, kind: 'overcharge', reason }), err => tell({ id, kind: 'overcharge', reason: `${reason}; спор не открыт: ${(err as Error).message}` }));
    ask<{ mark: Mark | null }>(agent, id, MT.mark).then(({ mark }) => {
      if (!mark || markHash(mark) !== (f.data as { about?: unknown }).about || mark.fee !== got) return wrong('счёт в сети — не тот, что в отметке');
      try { checkMark(agent, id, mark, 'exit'); } catch (err) { return wrong((err as Error).message); }
      return tell({ id, kind: 'left_unconfirmed', reason: `выезд записан без вашего подтверждения в ${mark.at}, счёт ${mark.fee}: не согласны — спорьте` });
    }).catch(err => wrong((err as Error).message));
  });
  return () => { off(); for (const id of [...timers.keys()]) drop(id); };
}
