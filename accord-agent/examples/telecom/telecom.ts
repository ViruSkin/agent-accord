// Связь у агента абонента (профиль telecom/v0, ADR 0075): тариф по скорости, проверка лицензии оператора, арбитр по
// жребию, договор с первым периодом, профиль eSIM — документом у абонента (данные активации — для устройства). Дальше всё
// приходит событиями по постоянному соединению: записи расхода (агент сверяет со счётчиком устройства и отвечает),
// простои, пороги. Скорость агент меряет до точки замера оператора, когда настоящая нагрузка упёрлась в полосу ниже
// гарантии или просит человек — не по таймеру. Каждый период агент платит сам разовым триггером, пересчитав счёт сам:
// плата, перерасход и компенсация за часы без гарантии. Акт окончания агент тоже проверяет сам.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, verifyCredentialBundle, subscribeStream, request, createEnvelope,
  documentDigest, hashId, verifyEnvelope, type KeyPair, type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type StreamSubscription,
  type MeetingToken, type ProximityLink } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, PAYOUT, MT, SIM_TYPE, EMERGENCY_CALL, DEFAULT_FEE_CAP, telecomPlan, periodPlan, drawArbiter, hasAllowances, periodStart, periodOf, billOf, hoursWithout,
  compensationOf, overageOf, usageChainErrors, usageHash, signAck, signDevice, measurementErrors, within, signDown, actHash, type ConnectAct,
  type TelecomPlan, type OperatorQuoteTerms, type PeriodQuoteTerms, type Money, type UsageRecord, type UsageAck, type Measurement, type Outage,
  type ProbeResult, type Bill, type Down } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
type Signed<T> = T & { sig: string };
export interface CheckedPlan {
  operator: Did; url: string; quote: Quote; terms: OperatorQuoteTerms; fee: Money;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/**
 * Котировка по находке (telecom.plan): лицензия оператора от реестра, плата не выше, скорость и гарантия не ниже, чем в
 * каталоге; арбитр — жребием. periods — сколько периодов (нет — до отмены), area — участок абонента.
 */
export async function quotePlan(agent: Agent, hit: Hit, o: { area: string; periods?: number; arbiters: ArbiterChoice }): Promise<CheckedPlan> {
  if (!hit.url) throw new Error('у оператора неизвестен адрес');
  const listed = hit.record.body as unknown as { code: string; fee: Money; down_mbps: number; up_mbps: number; min_down_mbps: number };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { plan: listed.code, area: o.area, ...(o.periods ? { periods: o.periods } : {}) });
  const t = quote.terms as unknown as OperatorQuoteTerms;
  const v = verifyCredentialBundle(t.credential, hit.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`паспорт оператора: ${v.errors.join('; ')}`);
  if (v.claims.telecom_license !== true) throw new Error('у оператора нет лицензии связи');
  if (t.plan.code !== listed.code || t.area !== o.area || (o.periods ?? null) !== (t.periods ?? null)) throw new Error('котировка — не на этот тариф, участок или срок');
  const price = await unseal(t.price as never, agent.keys) as unknown as { fee: Money };
  if (price.fee.amount !== t.plan.fee.amount || price.fee.amount > listed.fee.amount || price.fee.currency !== listed.fee.currency) throw new Error('плата выше, чем в каталоге');
  if (t.plan.speed.down_mbps < listed.down_mbps || t.plan.speed.up_mbps < listed.up_mbps || t.plan.guarantee.min_down_mbps < listed.min_down_mbps) throw new Error('скорость или гарантия ниже, чем в каталоге');
  if (t.operator_deposit.amount < t.plan.fee.amount) throw new Error('залог оператора меньше наибольшей компенсации за период');
  if (t.probe.key !== hit.author) throw new Error('точка замера — не оператора');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: t.plan.fee.amount * (t.periods ?? 12) + t.operator_deposit.amount, currency: t.plan.fee.currency })); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('нет общего арбитра с подходящей платой — без арбитра договор невозможен');
  return { operator: hit.author, url: hit.url, quote, terms: t, fee: price.fee,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

// ---------- договоры у агента ----------

/** Что агент помнит о договоре; usage, acks, measurements, outages — свои копии, по ним он сам считает счёт. */
export interface Contract {
  operator: Did; url: string; plan: TelecomPlan; from: string; periods: number | null; area: string; cap: number; tolerance_bp: number; chain: ChainRef;
  timing: OperatorQuoteTerms['timing']; paid: number[]; autopay: boolean; ended: boolean; closed: boolean; sim?: string;
  usage: Signed<UsageRecord>[]; acks: Signed<UsageAck>[]; measurements: Measurement[]; outages: Outage[]; downs: Signed<Down>[];
}
const file = (a: Agent) => join(a.dir, 'telecom.json');
const all = (a: Agent): Record<string, Contract> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const saveAll = (a: Agent, c: Record<string, Contract>) => writeFileSync(file(a), JSON.stringify(c, null, 2));
export const contract = (a: Agent, id: HashId): Contract | null => all(a)[id] ?? null;
const update = (a: Agent, id: HashId, f: (c: Contract) => Contract) => { const x = all(a); if (x[id]) { x[id] = f(x[id]!); saveAll(a, x); } };

/** События человеку: порог, проблема с оплатой, расхождение в счёте или акте. */
export type TelecomNotice = { agreement: HashId; kind: 'threshold' | 'payment' | 'bill' | 'closing' | 'usage' | 'closed' | 'sim' | 'activated'; detail: string };
const listeners: ((n: TelecomNotice) => void)[] = [];
export const onTelecom = (fn: (n: TelecomNotice) => void) => { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; };
const tell = (n: TelecomNotice) => { for (const fn of [...listeners]) fn(n); };

/** Счётчик устройства (телефон, роутер): итог по счётчику за период. Нет записи — устройство насчитало столько же. */
const device = new Map<string, number>();
export const deviceCounted = (id: HashId, period: number, total: number) => { device.set(`${id}|${period}`, total); };

/**
 * Договор: паспорт с полями по закону — только оператору; ключ устройства; лимит перерасхода — решение человека;
 * первый период — в эскроу. autopay — согласие «платить каждый период по счёту, пересчитанному агентом».
 */
export async function signPlan(agent: Agent, c: CheckedPlan, o: { chain: ChainRef; autopay: boolean; cap?: number }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('у абонента нет паспорта');
  const ref = `telecom:${c.quote.id}`;
  const me = agent.dealKey(ref);
  const at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: OperatorQuoteTerms['pay_to'] };
  const cap = o.cap ?? 0;
  if (cap > (hasAllowances(c.terms.plan) ? c.terms.plan.max_cap ?? 0 : 0)) throw new Error('лимит перерасхода больше, чем позволяет тариф');
  const terms = {
    plan: c.terms.plan.code, area: c.terms.area, from: c.terms.from, ...(c.terms.periods ? { periods: c.terms.periods } : {}), operator_url: c.url,
    device: agent.did, cap,
    subscriber_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures, c.terms.requires.fields) } as unknown as Json, [c.operator]),
    arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: c.fee.currency, plan: telecomPlan(c.terms.timing, { overage: hasAllowances(c.terms.plan), home: c.terms.plan.kind === 'home' }),
      keys: { subscriber: me, operator: c.terms.deal_key, arbiter: at.deal_key }, pay_to: { subscriber: agent.payTo(), operator: c.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { subscriber: agent.did, operator: c.operator, arbiter: c.arbiter.did }, terms,
    quotes: [c.quote, c.arbiter.quote], urls: { [c.operator]: c.url, [c.arbiter.did]: c.arbiter.url } });
  if (!res.ok) throw new Error(`оператор не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const x = all(agent);
  x[res.id] = { operator: c.operator, url: c.url, plan: c.terms.plan, from: c.terms.from, periods: c.terms.periods ?? null, area: c.terms.area, cap, tolerance_bp: c.terms.tolerance_bp,
    chain: o.chain, timing: c.terms.timing, paid: [0], autopay: o.autopay, ended: false, closed: false, usage: [], acks: [], measurements: [], outages: [], downs: [] };
  saveAll(agent, x);
  watchFacts(agent);
  const f = await agent.deals.fund(res.id, [{ cap: c.fee.amount, to: c.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  if (c.terms.subscriber_deposit.amount > 0) {
    const d = await agent.deals.deposit(res.id, [{ payout: PAYOUT.overage, cap: c.terms.subscriber_deposit.amount, to: c.terms.pay_to }], 'subscriber');
    if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  }
  watch(agent, res.id);
  arm(agent, res.id);
  return res.id;
}

// ---------- поток оператора: расход, простои, пороги ----------

const subs = new Map<string, StreamSubscription>();
/** Подписаться на поток договора: записи сверяются со счётчиком устройства и получают ответ сразу. */
export function watch(agent: Agent, id: HashId): Promise<void> {
  const key = agent.did + id;
  subs.get(key)?.close();
  const c = contract(agent, id);
  if (!c || c.closed) return Promise.resolve();
  let q: Promise<void> = Promise.resolve();
  const sub = subscribeStream(c.url, agent.keys, c.operator, MT.watch, { agreement: id, after: c.usage.length - 1 }, {
    onEvent: env => { q = q.then(() => onEvent(agent, id, env.type, env.body as Record<string, Json>)).catch(e => tell({ agreement: id, kind: 'usage', detail: (e as Error).message })); },
  });
  subs.set(key, sub);
  return sub.ready;
}
async function onEvent(agent: Agent, id: HashId, type: string, b: Record<string, Json>) {
  const c = contract(agent, id)!;
  if (type === MT.outage) {
    const o = b.outage as unknown as Outage;
    update(agent, id, x => ({ ...x, outages: [...x.outages.filter(y => y.id !== o.id), o] }));
  } else if (type === MT.usage) {
    const r = b.record as unknown as Signed<UsageRecord>;
    if (c.usage.some(x => x.seq === r.seq)) return;
    const chain = [...c.usage, r];
    const err = usageChainErrors(c.operator, chain);
    if (err.length) { tell({ agreement: id, kind: 'usage', detail: err.join('; ') }); return; }
    // сверка со счётчиком устройства: в пределах допуска — подтверждение, иначе возражение со своим итогом
    const own = device.get(`${id}|${r.period}`) ?? r.total;
    const ok = within(r.total, own, c.tolerance_bp);
    const ack = signAck(agent.keys, { agreement: id, seq: r.seq, record: usageHash(r), ok, ...(ok ? {} : { own }) });
    update(agent, id, x => ({ ...x, usage: chain, acks: [...x.acks, ack] }));
    await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: MT.ack, body: { agreement: id, acks: [ack] } as unknown as Json }), MT.acked);
    for (const w of [...acked]) w(id, r.seq);
  } else if (type === MT.threshold) {
    tell({ agreement: id, kind: 'threshold', detail: String(b.reached) });
  } else if (type === 'telecom.closed') {
    tell({ agreement: id, kind: 'closed', detail: 'договор закончен' });
  }
}
const acked = new Set<(id: HashId, seq: number) => void>();
/** Дождаться, пока запись с номером seq придёт потоком и агент на неё ответит (событие, не опрос). */
export function usageSeen(agent: Agent, id: HashId, seq: number): Promise<void> {
  if (contract(agent, id)?.acks.some(a => a.seq === seq)) return Promise.resolve();
  return new Promise(res => { const w = (i: HashId, s: number) => { if (i === id && s >= seq) { acked.delete(w); res(); } }; acked.add(w); });
}

// ---------- замер скорости ----------

/**
 * Замер до точки оператора: точка подписывает то, что видела сама, устройство — свой результат (deviceMbps; нет — то
 * же, что у точки). Замер обеих сторон агент сразу отдаёт оператору; принятый идёт в счёт у обеих сторон.
 */
export async function measure(agent: Agent, id: HashId, dir: 'down' | 'up', deviceMbps?: number): Promise<Measurement> {
  const c = contract(agent, id);
  if (!c) throw new Error('нет такого договора');
  const t = (contractQuote(agent, id)).probe;
  const res = await request(new HttpChannel(t.url), agent.keys, createEnvelope(agent.keys, { to: t.key, type: MT.probe, body: { agreement: id, nonce: crypto.randomUUID(), dir } }), MT.probeResult);
  const result = (res.body as unknown as { result: Signed<ProbeResult> }).result;
  const m: Measurement = { result, device: signDevice(agent.keys, { probe: hashId(result as unknown as Json), mbps: deviceMbps ?? result.mbps }) };
  const err = measurementErrors(m, { probe: t.key, device: agent.did, agreement: id });
  if (err.length) throw new Error(err.join('; '));
  const r = await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: MT.claim, body: { agreement: id, results: [m] } as unknown as Json }), MT.claimed);
  if (!((r.body as { accepted?: string[] }).accepted ?? []).includes(hashId(result as unknown as Json))) throw new Error('оператор не принял замер');
  update(agent, id, x => ({ ...x, measurements: [...x.measurements, m] }));
  return m;
}
const contractQuote = (agent: Agent, id: HashId) => {
  const c = contract(agent, id)!;
  return agent.deals.agreement(id)!.offer.quotes.find(q => q.issuer === c.operator)!.terms as unknown as OperatorQuoteTerms;
};
/** Отметка устройства «связи не было с from по to» — довод для арбитра при непризнанном простое. */
export function noteDown(agent: Agent, id: HashId, from: string, to: string) {
  const d = signDown(agent.keys, { agreement: id, from, to });
  update(agent, id, x => ({ ...x, downs: [...x.downs, d] }));
  return d;
}

// ---------- счёт и платёж за период ----------

/** Свой счёт за период k — по своим копиям записей, ответов, замеров и простоев. */
export function ownBill(agent: Agent, id: HashId, k: number): Bill {
  const c = contract(agent, id)!;
  return billOf({ from: c.from, t: c.timing, k, plan: c.plan, area: c.area, cap: c.cap, tolerance_bp: c.tolerance_bp, outages: c.outages, measurements: c.measurements, usage: c.usage, acks: c.acks });
}
/** Заплатить за период k: счёт оператора должен совпасть со своим до единицы; иначе — не платить и сказать человеку. */
export async function payPeriod(agent: Agent, id: HashId, k: number): Promise<HashId> {
  const c = contract(agent, id);
  if (!c) throw new Error('нет такого договора');
  if (c.ended || c.closed) throw new Error('договор кончается или закончен');
  const q = await agent.deals.requestQuote(c.operator, c.url, { telecom: id, period: k });
  const t = q.terms as unknown as PeriodQuoteTerms;
  if (t.telecom !== id || t.period !== k) throw new Error('котировка — не на этот период');
  const mine = ownBill(agent, id, k);
  if (JSON.stringify(t.bill) !== JSON.stringify(mine)) throw new Error(`счёт не сходится: у оператора ${JSON.stringify(t.bill)}, у агента ${JSON.stringify(mine)}`);
  const ref = `telecom-period:${q.id}`;
  const me = agent.dealKey(ref);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { subscriber: agent.did, operator: c.operator },
    terms: { telecom: id, period: k, payment: { mode: 'chain-escrow', chain: c.chain.did, chain_url: c.chain.url, currency: c.plan.fee.currency, plan: periodPlan(),
      keys: { subscriber: me, operator: t.deal_key }, pay_to: { subscriber: agent.payTo(), operator: t.pay_to } } } as unknown as Json,
    quotes: [q], urls: { [c.operator]: c.url } });
  if (!res.ok) throw new Error(`оператор не принял платёж: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: mine.total, to: t.pay_to }]);
  if (!f.ok) throw new Error(`платёж не прошёл: ${f.error}`);
  update(agent, id, x => ({ ...x, paid: [...new Set([...x.paid, k])].sort((a, b) => a - b) }));
  return res.id;
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const MAX_DELAY = 2 ** 31 - 1;
const nextPeriod = (c: Contract) => { for (let k = 1; c.periods === null || k < c.periods; k++) if (!c.paid.includes(k)) return k; return null; };
/** Разовый триггер ровно в начале следующего периода (не опрос). */
function arm(agent: Agent, id: HashId) {
  const key = agent.did + id;
  const old = timers.get(key); if (old) clearTimeout(old);
  timers.delete(key);
  const c = contract(agent, id);
  if (!c || c.ended || c.closed || !c.autopay) return;
  const k = nextPeriod(c);
  if (k === null) return;
  const left = periodStart(c.from, c.timing, k) - Date.now();
  timers.set(key, setTimeout(() => { timers.delete(key); if (left > MAX_DELAY) arm(agent, id); else void due(agent, id, k); }, Math.max(0, Math.min(left, MAX_DELAY))));
}
async function due(agent: Agent, id: HashId, k: number) {
  const c = contract(agent, id);
  if (!c || c.ended || c.closed || !c.autopay || c.paid.includes(k)) return;
  try { await payPeriod(agent, id, k); arm(agent, id); }
  catch (e) { tell({ agreement: id, kind: 'payment', detail: `период ${k}: ${(e as Error).message}` }); }
}

// ---------- подключение, окончание, спор ----------

const factWatch = new Set<string>();
/** Факты оператора по договорам: подключение — забрать профиль eSIM; акт окончания — проверить и подтвердить или спорить. */
function watchFacts(agent: Agent) {
  if (factWatch.has(agent.did)) return;
  factWatch.add(agent.did);
  agent.onDeals((e: DealEvent) => {
    if (e.kind !== 'fact') return;
    const f = e.change.fact as unknown as { event: string; role: string; data: Record<string, Json> } | null;
    const id = e.escrow as HashId, c = contract(agent, id);
    if (!c || !f || f.role !== 'operator') return;
    if (f.event === 'activated' && c.plan.kind === 'mobile') void fetchSim(agent, id, String(f.data.about)).catch(err => tell({ agreement: id, kind: 'usage', detail: (err as Error).message }));
    if (f.event === 'activated' && c.plan.kind === 'home') tell({ agreement: id, kind: 'activated', detail: String(f.data.about) });
    if (f.event === 'closing') void checkClosing(agent, id, f.data).catch(err => tell({ agreement: id, kind: 'closing', detail: (err as Error).message }));
  });
}
async function fetchSim(agent: Agent, id: HashId, about: string) {
  const c = contract(agent, id)!;
  await agent.fetchDocuments(c.operator, c.url);
  const sim = agent.documents.list(SIM_TYPE).find(h => documentDigest(h.document) === about);
  if (!sim) throw new Error('профиль eSIM не сходится с отпечатком в сети');
  const act = (Object.fromEntries(sim.disclosures.map(d => [d.name, d.value])) as Record<string, Json>).activation;
  await unseal(act as never, agent.keys);   // данные активации открываются только ключом устройства
  update(agent, id, x => ({ ...x, sim: sim.document.id }));
  tell({ agreement: id, kind: 'sim', detail: sim.document.id });
}
/** Профиль eSIM договора (документ у абонента). */
export const simOf = (agent: Agent, id: HashId) => { const c = contract(agent, id); return c?.sim ? agent.documents.get(c.sim) : null; };

/** Акт окончания: часы без гарантии и суммы — свои; сходится — подтвердить (closing_ok), нет — спор. */
async function checkClosing(agent: Agent, id: HashId, data: Record<string, Json>) {
  const c = contract(agent, id)!;
  const k = Number(data.period);
  const hours = hoursWithout({ from: c.from, t: c.timing, k, plan: c.plan, area: c.area, outages: c.outages, measurements: c.measurements, usage: c.usage });
  const wantComp = compensationOf(c.plan, hours.length), wantOver = overageOf(c.plan, { cap: c.cap, tolerance_bp: c.tolerance_bp, period: k, usage: c.usage, acks: c.acks });
  const comp = agent.party!.amount(String(data.compensation))?.value, over = data.overage ? agent.party!.amount(String(data.overage))?.value : 0;
  update(agent, id, x => ({ ...x, ended: true, closed: true }));
  subs.get(agent.did + id)?.close();
  if (comp !== wantComp || over !== wantOver || JSON.stringify(data.hours) !== JSON.stringify(hours)) {
    tell({ agreement: id, kind: 'closing', detail: `акт не сходится: компенсация ${comp} (нужно ${wantComp}), перерасход ${over} (нужно ${wantOver})` });
    await disputeTelecom(agent, id, 'акт окончания не сходится со своими записями и замерами');
    return;
  }
  const r = await agent.deals.fact(id, 'closing_ok', { about: hashId({ period: k, hours, compensation: wantComp, overage: wantOver } as unknown as Json) });
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
  tell({ agreement: id, kind: 'closing', detail: `акт принят: компенсация ${wantComp}, перерасход ${wantOver}` });
}
/** Интернет на дом: забрать у оператора акт мастера, который предстоит подтвердить встречей. */
export async function fetchAct(agent: Agent, id: HashId): Promise<{ pending: ConnectAct | null; act: ConnectAct | null }> {
  const c = contract(agent, id)!;
  const res = await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: 'telecom.act', body: { agreement: id } }), 'telecom.act');
  return res.body as unknown as { pending: ConnectAct | null; act: ConnectAct | null };
}
/** Встреча с мастером: устройство подтверждает встречу только под акт подключения своего адреса. null — отказ. */
export async function signConnect(agent: Agent, id: HashId, act: ConnectAct, link: ProximityLink): Promise<MeetingToken | null> {
  const c = contract(agent, id);
  if (!c || c.plan.kind !== 'home') throw new Error('это не договор интернета на дом');
  if (act.kind !== 'connect' || act.area !== c.area) throw new Error('акт — не подключения этого адреса');
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'operator' && q.about === h);
}
/** Прекратить договор: с конца текущего периода, следующего платежа нет. */
export async function endService(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'ended', {});
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
  update(agent, id, x => ({ ...x, ended: true }));
  arm(agent, id);
}
/** Лимит перерасхода — решение человека, действует сразу. */
export async function setCap(agent: Agent, id: HashId, cap: number) {
  const c = contract(agent, id)!;
  const r = await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: MT.cap, body: { agreement: id, cap } }), MT.capSet);
  update(agent, id, x => ({ ...x, cap: Number((r.body as { cap: number }).cap) }));
}
/** Спор — к арбитру: залог — плата арбитру, заявление. */
export async function disputeTelecom(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого договора');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, OperatorQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'subscriber');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  update(agent, id, x => ({ ...x, autopay: false })); arm(agent, id);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
/** После запуска агента: потоки и триггеры по всем договорам. */
export function resumeTelecom(agent: Agent) { watchFacts(agent); for (const id of Object.keys(all(agent))) { void watch(agent, id as HashId); arm(agent, id as HashId); } }
export function stopTelecom(agent: Agent) {
  for (const [k, t] of timers) if (k.startsWith(agent.did)) { clearTimeout(t); timers.delete(k); }
  for (const [k, s] of subs) if (k.startsWith(agent.did)) { s.close(); subs.delete(k); }
}
export { periodOf };

// ---------- экстренный вызов ----------

/**
 * Экстренный вызов с устройства — без договора, паспорта и денег: через любого оператора, чья сеть рядом. Оператор
 * называет службы участка, устройство подписывает вызов службе, оператор добавляет отметку соты и передаёт. Ответ
 * подписан самой службой — устройство его проверяет.
 */
export async function emergencyCall(device: KeyPair, op: { did: Did; url: string }, o: { area: string; text: string }) {
  const ch = new HttpChannel(op.url);
  const list = await request(ch, device, createEnvelope(device, { to: op.did, type: MT.emergencyServices, body: { area: o.area } }), MT.emergencyServices);
  const svc = ((list.body as { services?: { did: Did; name: string }[] }).services ?? [])[0];
  if (!svc) throw new Error('на участке нет экстренной службы');
  const call = createEnvelope(device, { to: svc.did, type: EMERGENCY_CALL, body: { text: o.text } });
  const r = await request(ch, device, createEnvelope(device, { to: op.did, type: MT.emergency, body: { area: o.area, call: call as unknown as Json } }), MT.emergency);
  const v = verifyEnvelope((r.body as { answer?: unknown }).answer);
  if (!v.ok || v.envelope.from !== svc.did || (v.envelope.body as { call?: unknown }).call !== call.id) throw new Error('ответ не от службы');
  return { service: svc, call: call.id, answer: v.envelope };
}
