// Аренда жилья у агента жильца (профиль lease/v0, ADR 0037): котировка с проверкой права сдавать (документ о
// собственности от реестра), арбитр по жребию, договор с первым месяцем и залогом, подпись актов заселения и выезда
// встречей по ближнему каналу (ADR 0026), спор. Каждый следующий месяц агент платит сам — разовым триггером ровно в
// день оплаты из договора (spec 05 §Регулярные платежи), а не опросом; цена — из договора, другую агент не заплатит.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, type Did, type Json, type Quote, type HashId } from 'accord-core';
import type { ArbiterFeeCap, MeetingToken, ProximityLink } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { sumOpens } from '../../../accord-chain/src/index.ts';
import { noticeAt, firstRent, PROFILE, PAYOUT, DEFAULT_FEE_CAP, leasePlan, monthPlan, drawArbiter, checkTitle, actHash, moveoutDebt, dueAt,
  type Act, type LandlordQuoteTerms, type MonthQuoteTerms, type PricePart, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedLease {
  landlord: Did; url: string; quote: Quote; terms: LandlordQuoteTerms; price: PricePart; address: string;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/** Котировка по находке (lease.unit): срок, цена, залог; право сдавать — документ о собственности; арбитр — жребием. */
export async function quoteLease(agent: Agent, hit: Hit, o: { months: number; arbiters: ArbiterChoice; auction?: { lot: string; price: number; credit: number } }): Promise<CheckedLease> {
  if (!hit.url) throw new Error('у хозяина неизвестен адрес');
  const unit = (hit.record.body as { unit: string }).unit;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { unit, months: o.months, ...(o.auction ? { lot: o.auction.lot } : {}) });
  // с торгов: договор по нашему лоту, цена месяца — наша ставка, зачтён ровно наш задаток
  if (o.auction) {
    const t = quote.terms as unknown as LandlordQuoteTerms, p = await unseal(t.price as never, agent.keys) as unknown as PricePart;
    if (t.auction !== o.auction.lot || p.rent.amount !== o.auction.price || p.credit?.amount !== o.auction.credit) throw new Error('договор — не по нашим торгам');
  }
  return checkQuote(agent, hit.author, hit.url, quote, unit, o, o.auction ? null : (hit.record.body as unknown as { rent: Money }).rent);
}

/** Проверить котировку договора (новой аренды или продления): право сдавать, цена, арбитр жребием. */
async function checkQuote(agent: Agent, landlord: Did, url: string, quote: Quote, unit: string, o: { months: number; arbiters: ArbiterChoice }, listed: Money | null): Promise<CheckedLease> {
  const hit = { author: landlord, url };
  const t = quote.terms as unknown as LandlordQuoteTerms;
  if (t.unit !== unit || t.months !== o.months) throw new Error('котировка — не на это жильё или срок');
  const title = checkTitle(t.title, { landlord, unit, view: (await agent.trust()).view });
  if (!title.ok) throw new Error(`право сдавать не подтверждено: ${title.errors.join('; ')}`);
  const price = await unseal(t.price as never, agent.keys) as unknown as PricePart;
  if (listed && (price.rent.amount > listed.amount || price.rent.currency !== listed.currency)) throw new Error('цена месяца выше, чем в объявлении');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: price.rent.amount * t.months + price.deposit.amount, currency: price.rent.currency })); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('нет общего арбитра с подходящей платой — без арбитра договор невозможен');
  return { landlord: hit.author, url: hit.url, quote, terms: t, price, address: title.address,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

// ---------- договоры у агента ----------

/** Что агент помнит о договоре: кому, сколько, когда платить, что оплачено, платить ли дальше (согласие человека). */
export interface Lease {
  landlord: Did; url: string; from: string; months: number; period_ms: number; rent: Money; chain: ChainRef;
  paid: number[]; autopay: boolean; ended: boolean;
}
const leasesFile = (a: Agent) => join(a.dir, 'leases.json');
const leases = (a: Agent): Record<string, Lease> => existsSync(leasesFile(a)) ? JSON.parse(readFileSync(leasesFile(a), 'utf8')) : {};
const saveLeases = (a: Agent, l: Record<string, Lease>) => writeFileSync(leasesFile(a), JSON.stringify(l, null, 2));
export const lease = (a: Agent, id: HashId): Lease | null => leases(a)[id] ?? null;
const update = (a: Agent, id: HashId, f: (l: Lease) => Lease) => { const all = leases(a); if (all[id]) { all[id] = f(all[id]!); saveLeases(a, all); } };

/** Что делать, когда заплатить сам агент не смог (хозяин отказал, не хватило денег): сказать человеку. */
export type RentProblem = { lease: HashId; month: number; reason: string };
const listeners: ((p: RentProblem) => void)[] = [];
export const onRentProblem = (fn: (p: RentProblem) => void) => { listeners.push(fn); };

/**
 * Договор: паспорт жильца (человек, якорь) — только хозяину; первый месяц и залог — в эскроу сети. autopay — согласие
 * человека «платить каждый месяц по цене договора до конца срока»; без него агент только напомнит человеку.
 */
export async function signLease(agent: Agent, l: CheckedLease, o: { chain: ChainRef; autopay: boolean }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('у жильца нет паспорта');
  const ref = `lease:${l.quote.id}`;
  const me = agent.dealKey(ref);
  const at = l.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: LandlordQuoteTerms['pay_to'] };
  const terms = {
    unit: l.terms.unit, from: l.terms.from, months: l.terms.months, landlord_url: l.url,
    tenant_credential: await seal({ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) } as unknown as Json, [l.landlord]),
    price: await seal(l.price as unknown as Json, [agent.did, l.landlord]),
    arbiter_pool: l.arbiter_pool, arbiter_quotes: l.arbiter_quotes as unknown as Json, arbiter_fee_cap: l.arbiter_fee_cap as unknown as Json, arbiter_url: l.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: l.price.rent.currency, plan: leasePlan(l.terms.months, l.terms.timing),
      keys: { tenant: me, landlord: l.terms.deal_key, arbiter: at.deal_key }, pay_to: { tenant: agent.payTo(), landlord: l.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { tenant: agent.did, landlord: l.landlord, arbiter: l.arbiter.did }, terms,
    quotes: [l.quote, l.arbiter.quote], urls: { [l.landlord]: l.url, [l.arbiter.did]: l.arbiter.url } });
  if (!res.ok) throw new Error(`хозяин не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: firstRent(l.price), to: l.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  const d = await agent.deals.deposit(res.id, [{ payout: PAYOUT.deposit, cap: l.price.deposit.amount, to: l.terms.pay_to }], 'tenant');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  const all = leases(agent);
  all[res.id] = { landlord: l.landlord, url: l.url, from: l.terms.from, months: l.terms.months, period_ms: l.terms.timing.period_ms, rent: l.price.rent, chain: o.chain,
    paid: [0], autopay: o.autopay, ended: false };
  saveLeases(agent, all);
  arm(agent, res.id);
  return res.id;
}

/**
 * Заплатить за месяц k: котировка хозяина на этот месяц, сделка со ссылкой на договор, деньги хозяину сразу.
 * Сумма — только цена из договора.
 */
export async function payMonth(agent: Agent, id: HashId, k: number): Promise<HashId> {
  const l = lease(agent, id);
  if (!l) throw new Error('нет такого договора');
  if (l.ended) throw new Error('договор закончен');
  const q = await agent.deals.requestQuote(l.landlord, l.url, { lease: id, month: k });
  const t = q.terms as unknown as MonthQuoteTerms;
  if (t.lease !== id || t.month !== k) throw new Error('котировка — не на этот месяц');
  const ref = `lease-month:${q.id}`;
  const me = agent.dealKey(ref);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { tenant: agent.did, landlord: l.landlord },
    terms: { lease: id, month: k, payment: { mode: 'chain-escrow', chain: l.chain.did, chain_url: l.chain.url, currency: l.rent.currency, plan: monthPlan(),
      keys: { tenant: me, landlord: t.deal_key }, pay_to: { tenant: agent.payTo(), landlord: t.pay_to } } } as unknown as Json,
    quotes: [q], urls: { [l.landlord]: l.url } });
  if (!res.ok) throw new Error(`хозяин не принял платёж: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: l.rent.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`платёж не прошёл: ${f.error}`);
  update(agent, id, x => ({ ...x, paid: [...new Set([...x.paid, k])].sort((a, b) => a - b) }));
  return res.id;
}

// ---------- регулярный платёж: разовый триггер в день оплаты ----------

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Наибольшая задержка setTimeout (~24,8 суток): дольше — ставим частями, каждая часть — тоже разовый триггер. */
const MAX_DELAY = 2 ** 31 - 1;
/** Следующий неоплаченный месяц срока или null. */
const nextMonth = (l: Lease) => { for (let k = 1; k < l.months; k++) if (!l.paid.includes(k)) return k; return null; };

function arm(agent: Agent, id: HashId) {
  const key = agent.did + id;
  const old = timers.get(key); if (old) clearTimeout(old);
  timers.delete(key);
  const l = lease(agent, id);
  if (!l || l.ended || !l.autopay) return;
  const k = nextMonth(l);
  if (k === null) return;
  const left = dueAt(l.from, { period_ms: l.period_ms } as never, k) - Date.now();
  timers.set(key, setTimeout(() => { timers.delete(key); if (left > MAX_DELAY) arm(agent, id); else void due(agent, id, k); }, Math.max(0, Math.min(left, MAX_DELAY))));
}
async function due(agent: Agent, id: HashId, k: number) {
  const l = lease(agent, id);
  if (!l || l.ended || !l.autopay || l.paid.includes(k)) return;
  try { await payMonth(agent, id, k); arm(agent, id); }
  catch (e) { for (const fn of listeners) fn({ lease: id, month: k, reason: (e as Error).message }); }
}
/** Человек отозвал согласие: дальше агент сам не платит (договор при этом не кончается — долг будет в акте выезда). */
export function stopAutopay(agent: Agent, id: HashId) { update(agent, id, l => ({ ...l, autopay: false })); arm(agent, id); }
/** Поставить триггеры по всем договорам (после запуска агента). */
export function resumeLeases(agent: Agent) { for (const id of Object.keys(leases(agent))) arm(agent, id as HashId); }
export function stopTimers(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(agent.did)) { clearTimeout(t); timers.delete(k); } }

// ---------- акты ----------

/** Забрать у хозяина акт, который предстоит подписать. */
export async function fetchAct(agent: Agent, id: HashId): Promise<{ pending: Act | null; checkin: Act | null }> {
  const l = lease(agent, id)!;
  const { request, createEnvelope } = await import('accord-core');
  const res = await request(new HttpChannel(l.url), agent.keys, createEnvelope(agent.keys, { to: l.landlord, type: 'lease.act', body: { agreement: id } }), 'lease.act');
  return res.body as unknown as { pending: Act | null; checkin: Act | null };
}
/** Встреча при заселении: устройство подтверждает встречу только под этот акт. null — отказ. */
export async function signCheckin(agent: Agent, id: HashId, act: Act, unit: string, link: ProximityLink): Promise<MeetingToken | null> {
  if (act.kind !== 'checkin' || act.unit !== unit) throw new Error('это не акт заселения этого жилья');
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'landlord' && q.about === h);
}
/**
 * Проверить акт выезда до подписи: агент сам считает долг по своим платежам — неверный долг не подпишет. Ущерб
 * решает человек: acceptDamage — сколько он согласен оставить хозяину (по умолчанию 0).
 */
export function checkMoveout(agent: Agent, id: HashId, act: Act, unit: string, acceptDamage = 0) {
  const l = lease(agent, id)!;
  if (act.kind !== 'moveout' || act.unit !== unit) throw new Error('это не акт выезда этого жилья');
  const early = (agent.deals.agreement(id)!.offer.quotes.find(q => q.issuer === l.landlord)?.terms as unknown as LandlordQuoteTerms | undefined)?.early_exit;
  const want = moveoutDebt({ from: l.from, at: act.at, months: l.months, period_ms: l.period_ms, paid: l.paid.length, rent: l.rent.amount,
    ...(early ? { early, notice_at: noticeAt((agent.party?.deal(id)?.facts ?? []) as never) } : {}) });
  if (act.months_due !== want.months_due || act.months_paid !== want.months_paid || act.debt !== want.debt)
    throw new Error(`в акте неверный долг: месяцев ${act.months_due}, оплачено ${act.months_paid}, долг ${act.debt}; должно быть ${want.months_due}, ${want.months_paid}, ${want.debt}`);
  if ((act.damage ?? 0) > acceptDamage) throw new Error(`ущерб ${act.damage} в акте — человек с ним не согласен`);
  if (!sumOpens(act.sums?.deduction, want.debt + (act.damage ?? 0))) throw new Error('в сеть уйдёт не то удержание, что в акте');
}
/** Встреча при выезде: долг пересчитан, ущерб принят человеком; после подписи агент больше не платит. */
export async function signMoveout(agent: Agent, id: HashId, act: Act, unit: string, link: ProximityLink, acceptDamage = 0): Promise<MeetingToken | null> {
  checkMoveout(agent, id, act, unit, acceptDamage);
  const h = actHash(act);
  const t = await agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'landlord' && q.about === h);
  if (t) { update(agent, id, l => ({ ...l, ended: true })); arm(agent, id); }
  return t;
}

/** Спор — к арбитру: факт «спор» останавливает автоматику, залог — плата арбитру (платит проигравший), заявление. */
export async function disputeLease(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого договора');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, LandlordQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'tenant');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  update(agent, id, l => ({ ...l, autopay: false })); arm(agent, id);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

// ---------- досрочный выезд и продление (ADR 0042) ----------

/** Предупредить о выезде: факт `notice` в сети, время — в подписанном факте. Дальше — по правилам из котировки. */
export async function giveNotice(agent: Agent, id: HashId, reason = '') {
  const r = await agent.deals.fact(id, 'notice', reason ? { reason } : {});
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
}
/**
 * Продлить: котировка хозяина на новый договор с начала следующего за прежним срока; цена — нынешняя (её решает
 * человек: newPrice в ответе). Дальше — как обычный договор (signLease); акт выезда по прежнему и акт заселения по
 * новому — одна встреча в день смены.
 */
export async function quoteRenewal(agent: Agent, id: HashId, o: { months: number; arbiters: ArbiterChoice }): Promise<CheckedLease> {
  const l = lease(agent, id);
  if (!l || l.ended) throw new Error('нет такого действующего договора');
  const quote = await agent.deals.requestQuote(l.landlord, l.url, { renew_of: id, months: o.months });
  const t = quote.terms as unknown as LandlordQuoteTerms;
  if (t.renew_of !== id) throw new Error('котировка — не продление этого договора');
  if (Date.parse(t.from) !== Date.parse(l.from) + l.months * l.period_ms) throw new Error('новый срок должен начаться сразу после прежнего');
  const unit = (agent.deals.agreement(id)!.offer.terms as { unit: string }).unit;
  return checkQuote(agent, l.landlord, l.url, quote, unit, o, null);
}
