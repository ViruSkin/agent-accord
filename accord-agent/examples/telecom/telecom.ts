// Telecom at the subscriber's agent (profile telecom/v0, ADR 0075): a plan by speed, a check of the operator's license, an arbiter drawn by
// lot, a contract with the first period, the eSIM profile as a document held by the subscriber (activation data is for the device). After that everything
// arrives as events over a persistent connection: usage records (the agent checks them against the device meter and answers),
// outages, thresholds. The agent measures speed to the operator's probe when real load hits a bandwidth below the
// guarantee or the person asks, not by a timer. For each period the agent pays itself by a one-shot trigger, having recalculated the bill:
// the fee, the overage and the compensation for hours without guarantee. The agent also checks the closing act itself.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, verifyCredentialBundle, subscribeStream, request, createEnvelope,
  documentDigest, hashId, verifyEnvelope, type KeyPair, type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type StreamSubscription,
  type MeetingToken, type ProximityLink, writeJson } from 'accord-core';
import { factBy, type DealEvent } from '../../../accord-chain/src/index.ts';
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
 * A quote for a hit (telecom.plan): the operator's license from the registry, a fee not above and a speed and guarantee not below those in the
 * catalog; the arbiter is drawn by lot. periods — how many periods (none — until cancelled), area — the subscriber's area.
 */
export async function quotePlan(agent: Agent, hit: Hit, o: { area: string; periods?: number; arbiters: ArbiterChoice }): Promise<CheckedPlan> {
  if (!hit.url) throw new Error("the operator's address is unknown");
  const listed = hit.record.body as unknown as { code: string; fee: Money; down_mbps: number; up_mbps: number; min_down_mbps: number };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { plan: listed.code, area: o.area, ...(o.periods ? { periods: o.periods } : {}) });
  const t = quote.terms as unknown as OperatorQuoteTerms;
  const v = verifyCredentialBundle(t.credential, hit.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`operator's passport: ${v.errors.join('; ')}`);
  if (v.claims.telecom_license !== true) throw new Error('the operator has no telecom license');
  if (t.plan.code !== listed.code || t.area !== o.area || (o.periods ?? null) !== (t.periods ?? null)) throw new Error('the quote is not for this plan, area or term');
  const price = await unseal(t.price as never, agent.keys) as unknown as { fee: Money };
  if (price.fee.amount !== t.plan.fee.amount || price.fee.amount > listed.fee.amount || price.fee.currency !== listed.fee.currency) throw new Error('the fee is higher than in the catalog');
  if (t.plan.speed.down_mbps < listed.down_mbps || t.plan.speed.up_mbps < listed.up_mbps || t.plan.guarantee.min_down_mbps < listed.min_down_mbps) throw new Error('the speed or the guarantee is lower than in the catalog');
  if (t.operator_deposit.amount < t.plan.fee.amount) throw new Error("the operator's deposit is less than the maximum compensation per period");
  if (t.probe.key !== hit.author) throw new Error("the probe is not the operator's");
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: t.plan.fee.amount * (t.periods ?? 12) + t.operator_deposit.amount, currency: t.plan.fee.currency })); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('no common arbiter has a suitable fee: a contract is impossible without an arbiter');
  return { operator: hit.author, url: hit.url, quote, terms: t, fee: price.fee,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

// ---------- contracts kept by the agent ----------

/** What the agent remembers about a contract; usage, acks, measurements, outages are its own copies, from which it calculates the bill itself. */
export interface Contract {
  operator: Did; url: string; plan: TelecomPlan; from: string; periods: number | null; area: string; cap: number; tolerance_bp: number; chain: ChainRef;
  timing: OperatorQuoteTerms['timing']; paid: number[]; autopay: boolean; ended: boolean; closed: boolean; sim?: string;
  usage: Signed<UsageRecord>[]; acks: Signed<UsageAck>[]; measurements: Measurement[]; outages: Outage[]; downs: Signed<Down>[];
}
const file = (a: Agent) => join(a.dir, 'telecom.json');
const all = (a: Agent): Record<string, Contract> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const saveAll = (a: Agent, c: Record<string, Contract>) => writeJson(file(a), c);
export const contract = (a: Agent, id: HashId): Contract | null => all(a)[id] ?? null;
const update = (a: Agent, id: HashId, f: (c: Contract) => Contract) => { const x = all(a); if (x[id]) { x[id] = f(x[id]!); saveAll(a, x); } };

/** Events for the person: a threshold, a payment problem, a discrepancy in the bill or the act. */
export type TelecomNotice = { agreement: HashId; kind: 'threshold' | 'payment' | 'bill' | 'closing' | 'usage' | 'closed' | 'sim' | 'activated'; detail: string };
const listeners: ((n: TelecomNotice) => void)[] = [];
export const onTelecom = (fn: (n: TelecomNotice) => void) => { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; };
const tell = (n: TelecomNotice) => { for (const fn of [...listeners]) fn(n); };

/** Device meter (phone, router): the metered total for the period. No record — the device counted the same. */
const device = new Map<string, number>();
export const deviceCounted = (id: HashId, period: number, total: number) => { device.set(`${id}|${period}`, total); };

/**
 * Contract: a passport with the fields required by law only for the operator; the device key; the overage cap is the person's decision;
 * the first period goes into escrow. autopay — consent "to pay for every period by the bill recalculated by the agent".
 */
export async function signPlan(agent: Agent, c: CheckedPlan, o: { chain: ChainRef; autopay: boolean; cap?: number }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('the subscriber has no passport');
  const ref = `telecom:${c.quote.id}`;
  const me = agent.dealKey(ref);
  const at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: OperatorQuoteTerms['pay_to'] };
  const cap = o.cap ?? 0;
  if (cap > (hasAllowances(c.terms.plan) ? c.terms.plan.max_cap ?? 0 : 0)) throw new Error('the overage cap is higher than the plan allows');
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
  if (!res.ok) throw new Error(`the operator did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const x = all(agent);
  x[res.id] = { operator: c.operator, url: c.url, plan: c.terms.plan, from: c.terms.from, periods: c.terms.periods ?? null, area: c.terms.area, cap, tolerance_bp: c.terms.tolerance_bp,
    chain: o.chain, timing: c.terms.timing, paid: [0], autopay: o.autopay, ended: false, closed: false, usage: [], acks: [], measurements: [], outages: [], downs: [] };
  saveAll(agent, x);
  watchFacts(agent);
  const f = await agent.deals.fund(res.id, [{ cap: c.fee.amount, to: c.terms.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  if (c.terms.subscriber_deposit.amount > 0) {
    const d = await agent.deals.deposit(res.id, [{ payout: PAYOUT.overage, cap: c.terms.subscriber_deposit.amount, to: c.terms.pay_to }], 'subscriber');
    if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  }
  watch(agent, res.id);
  arm(agent, res.id);
  return res.id;
}

// ---------- operator stream: usage, outages, thresholds ----------

const subs = new Map<string, StreamSubscription>();
/** Subscribe to the contract stream: records are checked against the device meter and answered at once. */
export function watch(agent: Agent, id: HashId): Promise<void> {
  const key = agent.did + id;
  subs.get(key)?.close();
  const c = contract(agent, id);
  if (!c || c.closed) return Promise.resolve();
  let q: Promise<void> = Promise.resolve();
  const sub = subscribeStream(c.url, agent.keys, c.operator, MT.watch, () => ({ agreement: id, after: (contract(agent, id)?.usage.length ?? 0) - 1 }), {
    keep: true,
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
    // check against the device meter: within the tolerance — an acknowledgement, otherwise an objection with our own total
    const own = device.get(`${id}|${r.period}`) ?? r.total;
    const ok = within(r.total, own, c.tolerance_bp);
    const ack = signAck(agent.keys, { agreement: id, seq: r.seq, record: usageHash(r), ok, ...(ok ? {} : { own }) });
    update(agent, id, x => ({ ...x, usage: chain, acks: [...x.acks, ack] }));
    await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: MT.ack, body: { agreement: id, acks: [ack] } as unknown as Json }), MT.acked);
    for (const w of [...acked]) w(id, r.seq);
  } else if (type === MT.threshold) {
    tell({ agreement: id, kind: 'threshold', detail: String(b.reached) });
  } else if (type === 'telecom.closed') {
    tell({ agreement: id, kind: 'closed', detail: 'the contract has ended' });
  }
}
const acked = new Set<(id: HashId, seq: number) => void>();
/** Wait until the record numbered seq arrives in the stream and the agent answers it (an event, not polling). */
export function usageSeen(agent: Agent, id: HashId, seq: number): Promise<void> {
  if (contract(agent, id)?.acks.some(a => a.seq === seq)) return Promise.resolve();
  return new Promise(res => { const w = (i: HashId, s: number) => { if (i === id && s >= seq) { acked.delete(w); res(); } }; acked.add(w); });
}

// ---------- speed measurement ----------

/**
 * A measurement to the operator's probe: the probe signs what it saw itself, the device its own result (deviceMbps; none — the
 * same as the probe). The agent hands the two-sided measurement to the operator at once; an accepted one counts in both parties' bills.
 */
export async function measure(agent: Agent, id: HashId, dir: 'down' | 'up', deviceMbps?: number): Promise<Measurement> {
  const c = contract(agent, id);
  if (!c) throw new Error('no such contract');
  const t = (contractQuote(agent, id)).probe;
  const res = await request(new HttpChannel(t.url), agent.keys, createEnvelope(agent.keys, { to: t.key, type: MT.probe, body: { agreement: id, nonce: crypto.randomUUID(), dir } }), MT.probeResult);
  const result = (res.body as unknown as { result: Signed<ProbeResult> }).result;
  const m: Measurement = { result, device: signDevice(agent.keys, { probe: hashId(result as unknown as Json), mbps: deviceMbps ?? result.mbps }) };
  const err = measurementErrors(m, { probe: t.key, device: agent.did, agreement: id });
  if (err.length) throw new Error(err.join('; '));
  const r = await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: MT.claim, body: { agreement: id, results: [m] } as unknown as Json }), MT.claimed);
  if (!((r.body as { accepted?: string[] }).accepted ?? []).includes(hashId(result as unknown as Json))) throw new Error('the operator did not accept the measurement');
  update(agent, id, x => ({ ...x, measurements: [...x.measurements, m] }));
  return m;
}
const contractQuote = (agent: Agent, id: HashId) => {
  const c = contract(agent, id)!;
  return agent.deals.agreement(id)!.offer.quotes.find(q => q.issuer === c.operator)!.terms as unknown as OperatorQuoteTerms;
};
/** The device's note "there was no service from from to to": an argument for the arbiter if an outage is not acknowledged. */
export function noteDown(agent: Agent, id: HashId, from: string, to: string) {
  const d = signDown(agent.keys, { agreement: id, from, to });
  update(agent, id, x => ({ ...x, downs: [...x.downs, d] }));
  return d;
}

// ---------- bill and payment for a period ----------

/** Our own bill for period k, from our copies of records, answers, measurements and outages. */
export function ownBill(agent: Agent, id: HashId, k: number): Bill {
  const c = contract(agent, id)!;
  return billOf({ from: c.from, t: c.timing, k, plan: c.plan, area: c.area, cap: c.cap, tolerance_bp: c.tolerance_bp, outages: c.outages, measurements: c.measurements, usage: c.usage, acks: c.acks });
}
/** Pay for period k: the operator's bill must match our own to the unit; otherwise do not pay and tell the person. */
export async function payPeriod(agent: Agent, id: HashId, k: number): Promise<HashId> {
  const c = contract(agent, id);
  if (!c) throw new Error('no such contract');
  if (c.ended || c.closed) throw new Error('the contract is ending or has ended');
  const q = await agent.deals.requestQuote(c.operator, c.url, { telecom: id, period: k });
  const t = q.terms as unknown as PeriodQuoteTerms;
  if (t.telecom !== id || t.period !== k) throw new Error('the quote is not for this period');
  const mine = ownBill(agent, id, k);
  if (JSON.stringify(t.bill) !== JSON.stringify(mine)) throw new Error(`the bill does not add up: the operator has ${JSON.stringify(t.bill)}, the agent has ${JSON.stringify(mine)}`);
  const ref = `telecom-period:${q.id}`;
  const me = agent.dealKey(ref);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { subscriber: agent.did, operator: c.operator },
    terms: { telecom: id, period: k, payment: { mode: 'chain-escrow', chain: c.chain.did, chain_url: c.chain.url, currency: c.plan.fee.currency, plan: periodPlan(),
      keys: { subscriber: me, operator: t.deal_key }, pay_to: { subscriber: agent.payTo(), operator: t.pay_to } } } as unknown as Json,
    quotes: [q], urls: { [c.operator]: c.url } });
  if (!res.ok) throw new Error(`the operator did not accept the payment: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: mine.total, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the payment failed: ${f.error}`);
  update(agent, id, x => ({ ...x, paid: [...new Set([...x.paid, k])].sort((a, b) => a - b) }));
  return res.id;
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const MAX_DELAY = 2 ** 31 - 1;
const nextPeriod = (c: Contract) => { for (let k = 1; c.periods === null || k < c.periods; k++) if (!c.paid.includes(k)) return k; return null; };
/** One-shot trigger exactly at the start of the next period (not polling). */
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
  catch (e) { tell({ agreement: id, kind: 'payment', detail: `period ${k}: ${(e as Error).message}` }); }
}

// ---------- connection, closing, dispute ----------

const factWatch = new Set<string>();
/** The operator's facts on contracts: connection — collect the eSIM profile; closing act — check it and confirm or dispute. */
function watchFacts(agent: Agent) {
  if (factWatch.has(agent.did)) return;
  factWatch.add(agent.did);
  agent.onDeals((e: DealEvent) => {
    if (e.kind !== 'fact') return;
    const f = e.change.fact as unknown as { event: string; role: string; data: Record<string, Json> } | null;
    const id = e.escrow as HashId, c = contract(agent, id);
    if (!c || !f || !factBy(e, f.event, 'operator')) return;             // a repeated fact changes nothing
    if (f.event === 'activated' && c.plan.kind === 'mobile') void fetchSim(agent, id, String(f.data.about)).catch(err => tell({ agreement: id, kind: 'usage', detail: (err as Error).message }));
    if (f.event === 'activated' && c.plan.kind === 'home') tell({ agreement: id, kind: 'activated', detail: String(f.data.about) });
    if (f.event === 'closing') void checkClosing(agent, id, f.data).catch(err => tell({ agreement: id, kind: 'closing', detail: (err as Error).message }));
  });
}
async function fetchSim(agent: Agent, id: HashId, about: string) {
  const c = contract(agent, id)!;
  await agent.fetchDocuments(c.operator, c.url);
  const sim = agent.documents.list(SIM_TYPE).find(h => documentDigest(h.document) === about);
  if (!sim) throw new Error('the eSIM profile does not match the digest in the network');
  const act = (Object.fromEntries(sim.disclosures.map(d => [d.name, d.value])) as Record<string, Json>).activation;
  await unseal(act as never, agent.keys);   // the activation data opens only with the device key
  update(agent, id, x => ({ ...x, sim: sim.document.id }));
  tell({ agreement: id, kind: 'sim', detail: sim.document.id });
}
/** The contract's eSIM profile (a document held by the subscriber). */
export const simOf = (agent: Agent, id: HashId) => { const c = contract(agent, id); return c?.sim ? agent.documents.get(c.sim) : null; };

/** Closing act: the hours without guarantee and the amounts are our own; if they match, confirm (closing_ok), if not, a dispute. */
async function checkClosing(agent: Agent, id: HashId, data: Record<string, Json>) {
  const c = contract(agent, id)!;
  const k = Number(data.period);
  const hours = hoursWithout({ from: c.from, t: c.timing, k, plan: c.plan, area: c.area, outages: c.outages, measurements: c.measurements, usage: c.usage });
  const wantComp = compensationOf(c.plan, hours.length), wantOver = overageOf(c.plan, { cap: c.cap, tolerance_bp: c.tolerance_bp, period: k, usage: c.usage, acks: c.acks });
  const comp = agent.party!.amount(String(data.compensation))?.value, over = data.overage ? agent.party!.amount(String(data.overage))?.value : 0;
  update(agent, id, x => ({ ...x, ended: true, closed: true }));
  subs.get(agent.did + id)?.close();
  if (comp !== wantComp || over !== wantOver || JSON.stringify(data.hours) !== JSON.stringify(hours)) {
    tell({ agreement: id, kind: 'closing', detail: `the act does not add up: compensation ${comp} (should be ${wantComp}), overage ${over} (should be ${wantOver})` });
    await disputeTelecom(agent, id, 'the closing act does not match our own records and measurements');
    return;
  }
  const r = await agent.deals.fact(id, 'closing_ok', { about: hashId({ period: k, hours, compensation: wantComp, overage: wantOver } as unknown as Json) });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
  tell({ agreement: id, kind: 'closing', detail: `act accepted: compensation ${wantComp}, overage ${wantOver}` });
}
/** Home internet: fetch from the operator the technician's act that is to be confirmed by a meeting. */
export async function fetchAct(agent: Agent, id: HashId): Promise<{ pending: ConnectAct | null; act: ConnectAct | null }> {
  const c = contract(agent, id)!;
  const res = await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: 'telecom.act', body: { agreement: id } }), 'telecom.act');
  return res.body as unknown as { pending: ConnectAct | null; act: ConnectAct | null };
}
/** Meeting with the technician: the device confirms the meeting only for the connection act of its own address. null — refusal. */
export async function signConnect(agent: Agent, id: HashId, act: ConnectAct, link: ProximityLink): Promise<MeetingToken | null> {
  const c = contract(agent, id);
  if (!c || c.plan.kind !== 'home') throw new Error('this is not a home internet contract');
  if (act.kind !== 'connect' || act.area !== c.area) throw new Error('the act is not for the connection of this address');
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'operator' && q.about === h);
}
/** End the contract: from the end of the current period, there is no next payment. */
export async function endService(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'ended', {});
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
  update(agent, id, x => ({ ...x, ended: true }));
  arm(agent, id);
}
/** The overage cap is the person's decision and takes effect at once. */
export async function setCap(agent: Agent, id: HashId, cap: number) {
  const c = contract(agent, id)!;
  const r = await request(new HttpChannel(c.url), agent.keys, createEnvelope(agent.keys, { to: c.operator, type: MT.cap, body: { agreement: id, cap } }), MT.capSet);
  update(agent, id, x => ({ ...x, cap: Number((r.body as { cap: number }).cap) }));
}
/** A dispute goes to the arbiter: the deposit is the arbiter fee, and a statement. */
export async function disputeTelecom(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such contract');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, OperatorQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'subscriber');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  update(agent, id, x => ({ ...x, autopay: false })); arm(agent, id);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
/** After the agent starts: streams and triggers for all contracts. */
export function resumeTelecom(agent: Agent) { watchFacts(agent); for (const id of Object.keys(all(agent))) { void watch(agent, id as HashId); arm(agent, id as HashId); } }
export function stopTelecom(agent: Agent) {
  for (const [k, t] of timers) if (k.startsWith(agent.did)) { clearTimeout(t); timers.delete(k); }
  for (const [k, s] of subs) if (k.startsWith(agent.did)) { s.close(); subs.delete(k); }
}
export { periodOf };

// ---------- emergency call ----------

/**
 * An emergency call from the device, without a contract, passport or money, through any operator whose network is nearby. The operator
 * names the services of the area, the device signs the call to the service, the operator adds a cell note and forwards it. The answer
 * is signed by the service itself, and the device verifies it.
 */
export async function emergencyCall(device: KeyPair, op: { did: Did; url: string }, o: { area: string; text: string }) {
  const ch = new HttpChannel(op.url);
  const list = await request(ch, device, createEnvelope(device, { to: op.did, type: MT.emergencyServices, body: { area: o.area } }), MT.emergencyServices);
  const svc = ((list.body as { services?: { did: Did; name: string }[] }).services ?? [])[0];
  if (!svc) throw new Error('the area has no emergency service');
  const call = createEnvelope(device, { to: svc.did, type: EMERGENCY_CALL, body: { text: o.text } });
  const r = await request(ch, device, createEnvelope(device, { to: op.did, type: MT.emergency, body: { area: o.area, call: call as unknown as Json } }), MT.emergency);
  const v = verifyEnvelope((r.body as { answer?: unknown }).answer);
  if (!v.ok || v.envelope.from !== svc.did || (v.envelope.body as { call?: unknown }).call !== call.id) throw new Error('the answer is not from the service');
  return { service: svc, call: call.id, answer: v.envelope };
}
