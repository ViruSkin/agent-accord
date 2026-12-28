// Utilities at the subscriber's agent (profile utility/v0, ADR 0103): a contract for a metering point — the tariff only from the
// regulator, a meter verified by a laboratory, a deposit and an arbiter drawn by lot. At the end of each period the agent itself, by a one-shot
// trigger rather than polling, takes a reading from the meter, calculates the bill by the tariff and pays only that. The end of the
// meter verification is a one-shot trigger: the person is told at once. The end of the contract is a last reading and a reconciliation of the debt.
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
/** The home meter: the agent takes readings from it (the device signs them itself). */
export type MeterDevice = { did: Did; read(): Reading };

/** Contract quote: the tariff is the regulator's document for this resource and zone, the deposit follows the tariff, the reading is ours. */
export async function quoteUtility(agent: Agent, supplier: { did: Did; url: string }, o: { point: string; resource: Resource; zone: string; meter: HeldDocument; device: MeterDevice; arbiters: ArbiterChoice }): Promise<CheckedUtility> {
  const view = (await agent.trust()).view;
  const m = checkMeter(presentDocument(o.meter, METER_FIELDS), agent.did, view, { resource: o.resource });
  if (!m.ok || m.meter.meter !== o.device.did) throw new Error(`meter: ${m.ok ? 'wrong one' : m.errors.join('; ')}`);
  const reading = o.device.read();
  const quote = await agent.deals.requestQuote(supplier.did, supplier.url, { point: o.point, meter: presentDocument(o.meter, METER_FIELDS) as unknown as Json, reading: reading as unknown as Json });
  const t = quote.terms as unknown as SupplierQuoteTerms;
  const tr = checkTariff(t.tariff, supplier.did, view, { resource: o.resource, zone: o.zone });
  if (!tr.ok) throw new Error(`the tariff is not confirmed: ${tr.errors.join('; ')}`);
  if (t.point !== o.point || t.meter !== o.device.did || t.until !== m.meter.until || JSON.stringify(t.base) !== JSON.stringify(reading)) throw new Error('the quote is not for our metering point, meter or reading');
  if (t.deposit.amount !== depositOf(tr.tariff) || t.deposit.currency !== tr.tariff.currency) throw new Error('the deposit does not follow the tariff');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, t.deposit)); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('no common arbiter has a suitable fee: a contract is impossible without an arbiter');
  return { supplier: supplier.did, url: supplier.url, quote, terms: t, tariff: tr.tariff, meter: o.meter,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

// ---------- contracts kept by the agent ----------

/** What the agent remembers about a contract: with whom, the resource and zone, the terms, the meter and its verification, the last accepted reading, what is paid. */
export interface Utility {
  supplier: Did; url: string; resource: Resource; zone: string; from: string; period_ms: number; currency: string; chain: ChainRef;
  meter: Did; until: string; base: Reading | null; paid: number[]; autopay: boolean; ended: boolean;
  /** A new meter verification not yet presented to the supplier (it goes with the next payment). */
  renewal?: HeldDocument;
  /** The verification end date the person has already been told about. */
  told_until?: string;
}
const file = (a: Agent) => join(a.dir, 'utilities.json');
const all = (a: Agent): Record<string, Utility> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const saveAll = (a: Agent, x: Record<string, Utility>) => writeFileSync(file(a), JSON.stringify(x, null, 2));
export const utility = (a: Agent, id: HashId): Utility | null => all(a)[id] ?? null;
const update = (a: Agent, id: HashId, f: (u: Utility) => Utility) => { const x = all(a); if (x[id]) { x[id] = f(x[id]!); saveAll(a, x); } };

/** For the person: the agent could not pay, or the meter verification has expired. */
export type UtilityNotice = { utility: HashId; kind: 'payment_failed' | 'verification_expired'; period?: number; reason: string };
const listeners: ((n: UtilityNotice) => void)[] = [];
export const onUtilityNotice = (fn: (n: UtilityNotice) => void) => { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; };
const tell = (n: UtilityNotice) => { for (const fn of [...listeners]) fn(n); };
/** Home meters: devices in the agent's memory (after a restart they are attached again with attachMeter). */
const devices = new Map<string, MeterDevice>();
export const attachMeter = (agent: Agent, d: MeterDevice) => { devices.set(agent.did + d.did, d); };
const deviceOf = (agent: Agent, u: Utility) => { const d = devices.get(agent.did + u.meter); if (!d) throw new Error('the meter is not connected to the agent'); return d; };

/** Contract: a deposit by the tariff goes into network escrow; autopay — the person's consent to pay for every period by the meter and the regulated tariff. */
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
  if (!res.ok) throw new Error(`the supplier did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: t.deposit.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the deposit was not locked: ${f.error}`);
  saveAll(agent, { ...all(agent), [res.id]: { supplier: u.supplier, url: u.url, resource: t.resource, zone: t.zone, from: t.from, period_ms: t.timing.period_ms, currency: t.deposit.currency,
    chain: o.chain, meter: t.meter, until: t.until, base: t.base, paid: [], autopay: o.autopay, ended: false } });
  arm(agent, res.id);
  return res.id;
}

/**
 * Pay for period k: the meter reading now, the supplier's quote; the agent itself checks the tariff (the regulator's document,
 * in force) and recalculates the bill, and pays no other amount.
 */
export async function payPeriod(agent: Agent, id: HashId, k: number): Promise<HashId> {
  const u = utility(agent, id);
  if (!u || u.ended) throw new Error('no such active contract');
  const r = deviceOf(agent, u).read();
  const q = await agent.deals.requestQuote(u.supplier, u.url, { utility: id, period: k, reading: r as unknown as Json,
    ...(u.renewal ? { meter: presentDocument(u.renewal, METER_FIELDS) as unknown as Json } : {}) });
  const t = q.terms as unknown as PeriodQuoteTerms;
  if (t.utility !== id || t.period !== k || JSON.stringify(t.reading) !== JSON.stringify(r)) throw new Error('the quote is not for this period or reading');
  const tr = checkTariff(t.tariff, u.supplier, (await agent.trust()).view, { resource: u.resource, zone: u.zone });
  if (!tr.ok || tr.tariff.currency !== u.currency) throw new Error(`the tariff is not confirmed: ${tr.ok ? 'currency' : tr.errors.join('; ')}`);
  let { base, until } = u;
  if (u.renewal) {
    const m = checkMeter(presentDocument(u.renewal, METER_FIELDS), agent.did, (await agent.trust()).view, { resource: u.resource });
    if (!m.ok) throw new Error(`meter verification: ${m.errors.join('; ')}`);
    base = renewBase(base, until, r.at); until = m.meter.until;
  }
  const bill = billOf(tr.tariff, base, r, u.meter, until);
  if (JSON.stringify(bill) !== JSON.stringify(t.bill)) throw new Error(`the bill does not add up: the supplier has ${t.bill.total}, by the tariff ${bill.total}`);
  const ref = `utility-period:${q.id}`;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { subscriber: agent.did, supplier: u.supplier },
    terms: { utility: id, period: k, payment: { mode: 'chain-escrow', chain: u.chain.did, chain_url: u.chain.url, currency: u.currency, plan: periodPlan(),
      keys: { subscriber: agent.dealKey(ref), supplier: t.deal_key }, pay_to: { subscriber: agent.payTo(), supplier: t.pay_to } } } as unknown as Json,
    quotes: [q], urls: { [u.supplier]: u.url } });
  if (!res.ok) throw new Error(`the supplier did not accept the payment: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: bill.total, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the payment failed: ${f.error}`);
  update(agent, id, x => { const { renewal: _r, ...rest } = x; return { ...rest, until, paid: [...x.paid, k], base: nextBase(r, x.meter, until) }; });
  return res.id;
}

/** A new meter verification (the laboratory's document): presented to the supplier with the next payment. */
export function renewVerification(agent: Agent, id: HashId, doc: HeldDocument) {
  update(agent, id, u => ({ ...u, renewal: doc }));
  arm(agent, id);
}

// ---------- one-shot triggers: end of the period and end of the meter verification ----------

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
  // end of the verification — a one-shot trigger (already past — fires at once); the person is told once for each end date
  if (!u.renewal && u.told_until !== u.until) set(`${agent.did}|${id}|until`, Date.parse(u.until), () => {
    update(agent, id, x => ({ ...x, told_until: u.until }));
    tell({ utility: id, kind: 'verification_expired', reason: `the meter verification expired on ${u.until}: until a new one, the consumption norm applies` });
  });
}
export function resumeUtilities(agent: Agent) { for (const id of Object.keys(all(agent))) arm(agent, id as HashId); }
export function stopUtilityTimers(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(`${agent.did}|`)) { clearTimeout(t); timers.delete(k); } }
export function stopUtilityAutopay(agent: Agent, id: HashId) { update(agent, id, u => ({ ...u, autopay: false })); arm(agent, id); }

// ---------- closing ----------

/**
 * End the contract: the last reading goes to the supplier, which records an act with the debt. The agent calculates the debt itself: if it matches,
 * it confirms (the rest of the deposit comes back at once), if not, a dispute goes to the arbiter.
 */
export async function closeUtility(agent: Agent, id: HashId): Promise<{ debt: number; unpaid: number }> {
  const u = utility(agent, id);
  if (!u || u.ended) throw new Error('no such active contract');
  const r = deviceOf(agent, u).read();
  const res = await request(new HttpChannel(u.url), agent.keys, createEnvelope(agent.keys, { to: u.supplier, type: MT.close, body: { agreement: id, reading: r as unknown as Json } }), MT.close);
  const act = res.body as unknown as { debt: number; unpaid: number; reading: Reading; tariff: Json };
  update(agent, id, x => ({ ...x, ended: true })); arm(agent, id);
  // the debt is by the regulated tariff in force now (the supplier presents it in the act)
  const tr = checkTariff(act.tariff, u.supplier, (await agent.trust()).view, { resource: u.resource, zone: u.zone });
  const unpaid = Math.max(0, started(u.from, { period_ms: u.period_ms } as never, r.at) - u.paid.length);
  const want = tr.ok ? finalDebt(tr.tariff, u.base, r, u.meter, u.until, unpaid) : NaN;
  if (JSON.stringify(act.reading) !== JSON.stringify(r) || act.unpaid !== unpaid || act.debt !== want) {
    await disputeUtility(agent, id, `closing act: debt ${act.debt} for ${act.unpaid}, by the meter and the tariff ${want} for ${unpaid}`);
    throw new Error(`the debt does not add up: ${act.debt} instead of ${want}, a dispute is with the arbiter`);
  }
  const ok = await agent.deals.fact(id, 'final_ok', {});
  if (!ok.ok) throw new Error(ok.error ?? 'the network did not accept the confirmation');
  return { debt: act.debt, unpaid };
}

/** A dispute goes to the arbiter: the disputed fact, the deposit is the arbiter fee (the loser pays), and a statement. */
export async function disputeUtility(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such contract');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, SupplierQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'subscriber');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
