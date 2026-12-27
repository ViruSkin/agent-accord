// Коммунальные услуги у агента абонента (профиль utility/v0, ADR 0103): договор на точку учёта — тариф только от
// регулятора, счётчик с поверкой лаборатории, залог и арбитр по жребию. В конце каждого периода агент сам — разовым
// триггером, не опросом — берёт показание у счётчика, сам считает счёт по тарифу и платит только его. Окончание
// поверки — разовый триггер: человеку говорят сразу. Окончание договора — последнее показание и сверка долга.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, commonArbiters, presentDocument, request, createEnvelope, HttpChannel, openDispute, type Did, type Json, type Quote, type HashId, type HeldDocument, type ArbiterFeeCap } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, METER_FIELDS, utilityPlan, periodPlan, drawArbiter, checkTariff, checkMeter, billOf, nextBase, renewBase, finalDebt, depositOf,
  started, periodEnd, type Resource, type Reading, type Tariff, type SupplierQuoteTerms, type PeriodQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedUtility {
  supplier: Did; url: string; quote: Quote; terms: SupplierQuoteTerms; tariff: Tariff; meter: HeldDocument;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}
/** Счётчик дома: агент берёт у него показание (устройство подписывает само). */
export type MeterDevice = { did: Did; read(): Reading };

/** Котировка договора: тариф — документ регулятора на этот ресурс и зону, залог — по тарифу, показание — наше. */
export async function quoteUtility(agent: Agent, supplier: { did: Did; url: string }, o: { point: string; resource: Resource; zone: string; meter: HeldDocument; device: MeterDevice; arbiters: ArbiterChoice }): Promise<CheckedUtility> {
  const view = (await agent.trust()).view;
  const m = checkMeter(presentDocument(o.meter, METER_FIELDS), agent.did, view, { resource: o.resource });
  if (!m.ok || m.meter.meter !== o.device.did) throw new Error(`счётчик: ${m.ok ? 'не тот' : m.errors.join('; ')}`);
  const reading = o.device.read();
  const quote = await agent.deals.requestQuote(supplier.did, supplier.url, { point: o.point, meter: presentDocument(o.meter, METER_FIELDS) as unknown as Json, reading: reading as unknown as Json });
  const t = quote.terms as unknown as SupplierQuoteTerms;
  const tr = checkTariff(t.tariff, supplier.did, view, { resource: o.resource, zone: o.zone });
  if (!tr.ok) throw new Error(`тариф не подтверждён: ${tr.errors.join('; ')}`);
  if (t.point !== o.point || t.meter !== o.device.did || t.until !== m.meter.until || JSON.stringify(t.base) !== JSON.stringify(reading)) throw new Error('котировка — не на нашу точку, счётчик или показание');
  if (t.deposit.amount !== depositOf(tr.tariff) || t.deposit.currency !== tr.tariff.currency) throw new Error('залог не по тарифу');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, t.deposit)); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('нет общего арбитра с подходящей платой — без арбитра договор невозможен');
  return { supplier: supplier.did, url: supplier.url, quote, terms: t, tariff: tr.tariff, meter: o.meter,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

// ---------- договоры у агента ----------

/** Что агент помнит о договоре: кому, ресурс и зона, сроки, счётчик и поверка, последнее принятое показание, оплаченное. */
export interface Utility {
  supplier: Did; url: string; resource: Resource; zone: string; from: string; period_ms: number; currency: string; chain: ChainRef;
  meter: Did; until: string; base: Reading | null; paid: number[]; autopay: boolean; ended: boolean;
  /** Новая поверка, ещё не предъявленная поставщику (уйдёт со следующим платежом). */
  renewal?: HeldDocument;
  /** Срок поверки, о конце которого человеку уже сказали. */
  told_until?: string;
}
const file = (a: Agent) => join(a.dir, 'utilities.json');
const all = (a: Agent): Record<string, Utility> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const saveAll = (a: Agent, x: Record<string, Utility>) => writeFileSync(file(a), JSON.stringify(x, null, 2));
export const utility = (a: Agent, id: HashId): Utility | null => all(a)[id] ?? null;
const update = (a: Agent, id: HashId, f: (u: Utility) => Utility) => { const x = all(a); if (x[id]) { x[id] = f(x[id]!); saveAll(a, x); } };

/** Человеку: агент не смог заплатить или поверка счётчика кончилась. */
export type UtilityNotice = { utility: HashId; kind: 'payment_failed' | 'verification_expired'; period?: number; reason: string };
const listeners: ((n: UtilityNotice) => void)[] = [];
export const onUtilityNotice = (fn: (n: UtilityNotice) => void) => { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; };
const tell = (n: UtilityNotice) => { for (const fn of [...listeners]) fn(n); };
/** Счётчики дома — устройства в памяти агента (после перезапуска подключаются снова attachMeter). */
const devices = new Map<string, MeterDevice>();
export const attachMeter = (agent: Agent, d: MeterDevice) => { devices.set(agent.did + d.did, d); };
const deviceOf = (agent: Agent, u: Utility) => { const d = devices.get(agent.did + u.meter); if (!d) throw new Error('счётчик не подключён к агенту'); return d; };

/** Договор: залог по тарифу — в эскроу сети; autopay — согласие человека платить каждый период по счётчику и тарифу регулятора. */
export async function signUtility(agent: Agent, u: CheckedUtility, o: { chain: ChainRef; autopay: boolean; device: MeterDevice }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  attachMeter(agent, o.device);
  const ref = `utility:${u.quote.id}`, t = u.terms;
  const at = u.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: SupplierQuoteTerms['pay_to'] };
  const terms = {
    point: t.point, resource: t.resource, zone: t.zone, from: t.from, supplier_url: u.url,
    arbiter_pool: u.arbiter_pool, arbiter_quotes: u.arbiter_quotes as unknown as Json, arbiter_fee_cap: u.arbiter_fee_cap as unknown as Json, arbiter_url: u.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.deposit.currency, plan: utilityPlan(t.timing),
      keys: { subscriber: agent.dealKey(ref), supplier: t.deal_key, arbiter: at.deal_key }, pay_to: { subscriber: agent.payTo(), supplier: t.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { subscriber: agent.did, supplier: u.supplier, arbiter: u.arbiter.did }, terms,
    quotes: [u.quote, u.arbiter.quote], urls: { [u.supplier]: u.url, [u.arbiter.did]: u.arbiter.url } });
  if (!res.ok) throw new Error(`поставщик не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: t.deposit.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`залог не заблокирован: ${f.error}`);
  saveAll(agent, { ...all(agent), [res.id]: { supplier: u.supplier, url: u.url, resource: t.resource, zone: t.zone, from: t.from, period_ms: t.timing.period_ms, currency: t.deposit.currency,
    chain: o.chain, meter: t.meter, until: t.until, base: t.base, paid: [], autopay: o.autopay, ended: false } });
  arm(agent, res.id);
  return res.id;
}

/**
 * Заплатить период k: показание счётчика сейчас, котировка поставщика; агент сам проверяет тариф (документ регулятора,
 * действующий) и пересчитывает счёт — другой суммы не заплатит.
 */
export async function payPeriod(agent: Agent, id: HashId, k: number): Promise<HashId> {
  const u = utility(agent, id);
  if (!u || u.ended) throw new Error('нет такого действующего договора');
  const r = deviceOf(agent, u).read();
  const q = await agent.deals.requestQuote(u.supplier, u.url, { utility: id, period: k, reading: r as unknown as Json,
    ...(u.renewal ? { meter: presentDocument(u.renewal, METER_FIELDS) as unknown as Json } : {}) });
  const t = q.terms as unknown as PeriodQuoteTerms;
  if (t.utility !== id || t.period !== k || JSON.stringify(t.reading) !== JSON.stringify(r)) throw new Error('котировка — не на этот период или показание');
  const tr = checkTariff(t.tariff, u.supplier, (await agent.trust()).view, { resource: u.resource, zone: u.zone });
  if (!tr.ok || tr.tariff.currency !== u.currency) throw new Error(`тариф не подтверждён: ${tr.ok ? 'валюта' : tr.errors.join('; ')}`);
  let { base, until } = u;
  if (u.renewal) {
    const m = checkMeter(presentDocument(u.renewal, METER_FIELDS), agent.did, (await agent.trust()).view, { resource: u.resource });
    if (!m.ok) throw new Error(`поверка: ${m.errors.join('; ')}`);
    base = renewBase(base, until, r.at); until = m.meter.until;
  }
  const bill = billOf(tr.tariff, base, r, u.meter, until);
  if (JSON.stringify(bill) !== JSON.stringify(t.bill)) throw new Error(`счёт не сходится: у поставщика ${t.bill.total}, по тарифу ${bill.total}`);
  const ref = `utility-period:${q.id}`;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { subscriber: agent.did, supplier: u.supplier },
    terms: { utility: id, period: k, payment: { mode: 'chain-escrow', chain: u.chain.did, chain_url: u.chain.url, currency: u.currency, plan: periodPlan(),
      keys: { subscriber: agent.dealKey(ref), supplier: t.deal_key }, pay_to: { subscriber: agent.payTo(), supplier: t.pay_to } } } as unknown as Json,
    quotes: [q], urls: { [u.supplier]: u.url } });
  if (!res.ok) throw new Error(`поставщик не принял платёж: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: bill.total, to: t.pay_to }]);
  if (!f.ok) throw new Error(`платёж не прошёл: ${f.error}`);
  update(agent, id, x => { const { renewal: _r, ...rest } = x; return { ...rest, until, paid: [...x.paid, k], base: nextBase(r, x.meter, until) }; });
  return res.id;
}

/** Новая поверка счётчика (документ лаборатории): предъявляется поставщику со следующим платежом. */
export function renewVerification(agent: Agent, id: HashId, doc: HeldDocument) {
  update(agent, id, u => ({ ...u, renewal: doc }));
  arm(agent, id);
}

// ---------- разовые триггеры: конец периода и конец поверки ----------

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const MAX_DELAY = 2 ** 31 - 1;
const set = (key: string, at: number, fn: () => void) => {
  const old = timers.get(key); if (old) clearTimeout(old);
  const left = at - Date.now();
  timers.set(key, setTimeout(() => { timers.delete(key); if (left > MAX_DELAY) set(key, at, fn); else fn(); }, Math.max(0, Math.min(left, MAX_DELAY))));
};
function arm(agent: Agent, id: HashId) {
  for (const k of [`${agent.did}|${id}|pay`, `${agent.did}|${id}|until`]) { const t = timers.get(k); if (t) clearTimeout(t); timers.delete(k); }
  const u = utility(agent, id);
  if (!u || u.ended) return;
  const timing = { period_ms: u.period_ms } as never;
  if (u.autopay) {
    const k = u.paid.length;
    set(`${agent.did}|${id}|pay`, periodEnd(u.from, timing, k), () => {
      payPeriod(agent, id, k).then(() => arm(agent, id), e => tell({ utility: id, kind: 'payment_failed', period: k, reason: (e as Error).message }));
    });
  }
  // конец поверки — разовый триггер (уже прошёл — сработает сразу); человеку говорят один раз на каждый срок
  if (!u.renewal && u.told_until !== u.until) set(`${agent.did}|${id}|until`, Date.parse(u.until), () => {
    update(agent, id, x => ({ ...x, told_until: u.until }));
    tell({ utility: id, kind: 'verification_expired', reason: `поверка счётчика кончилась ${u.until}: до новой поверки — по нормативу` });
  });
}
export function resumeUtilities(agent: Agent) { for (const id of Object.keys(all(agent))) arm(agent, id as HashId); }
export function stopUtilityTimers(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(`${agent.did}|`)) { clearTimeout(t); timers.delete(k); } }
export function stopUtilityAutopay(agent: Agent, id: HashId) { update(agent, id, u => ({ ...u, autopay: false })); arm(agent, id); }

// ---------- окончание ----------

/**
 * Прекратить договор: последнее показание поставщику, он записывает акт с долгом. Агент сам считает долг: сошёлся —
 * подтверждает (остаток залога вернётся сразу), нет — спор к арбитру.
 */
export async function closeUtility(agent: Agent, id: HashId): Promise<{ debt: number; unpaid: number }> {
  const u = utility(agent, id);
  if (!u || u.ended) throw new Error('нет такого действующего договора');
  const r = deviceOf(agent, u).read();
  const res = await request(new HttpChannel(u.url), agent.keys, createEnvelope(agent.keys, { to: u.supplier, type: MT.close, body: { agreement: id, reading: r as unknown as Json } }), MT.close);
  const act = res.body as unknown as { debt: number; unpaid: number; reading: Reading; tariff: Json };
  update(agent, id, x => ({ ...x, ended: true })); arm(agent, id);
  // долг — по тарифу регулятора, действующему сейчас (поставщик предъявляет его в акте)
  const tr = checkTariff(act.tariff, u.supplier, (await agent.trust()).view, { resource: u.resource, zone: u.zone });
  const unpaid = Math.max(0, started(u.from, { period_ms: u.period_ms } as never, r.at) - u.paid.length);
  const want = tr.ok ? finalDebt(tr.tariff, u.base, r, u.meter, u.until, unpaid) : NaN;
  if (JSON.stringify(act.reading) !== JSON.stringify(r) || act.unpaid !== unpaid || act.debt !== want) {
    await disputeUtility(agent, id, `акт окончания: долг ${act.debt} за ${act.unpaid}, по счётчику и тарифу — ${want} за ${unpaid}`);
    throw new Error(`долг не сходится: ${act.debt} вместо ${want} — спор у арбитра`);
  }
  const ok = await agent.deals.fact(id, 'final_ok', {});
  if (!ok.ok) throw new Error(ok.error ?? 'сеть не приняла подтверждение');
  return { debt: act.debt, unpaid };
}

/** Спор — к арбитру: факт «спор», залог — плата арбитру (платит проигравший), заявление. */
export async function disputeUtility(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого договора');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, SupplierQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'subscriber');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
