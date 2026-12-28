// Profile telecom/v0 (accord-protocol/spec/domains/telecom, ADR 0075): telecom — a mobile operator (eSIM only) and home
// internet. A plan sells speed, data is unlimited by default. Quality is not left to one side to measure, hence a two-sided
// speed measurement (the operator's probe and the subscriber's device each sign their own) and two-sided usage metering
// (the operator's records and the agent's replies) for data packages and fair use. Payments per period follow spec 05 §Recurring
// payments: the subscriber's agent pays by itself by a one-shot trigger; the period's bill has the fee, overage and compensation for hours without
// guarantee. The same for both sides: copies in accord-node/examples/telecom and accord-agent/examples/telecom.
import { arbiterQuoteFee, hashId, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, fromB64u, signBytes, verifyBytes, concat, utf8,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type KeyPair, type Credential, type Disclosure, type TrustView } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'telecom/v0';
/** eSIM profile: a document held by the subscriber, the activation data is sealed for their device. */
export const SIM_TYPE = 'telecom.sim';
/** Home internet connection act: the technician laid the cable; the subscriber confirms the meeting under the act hash. */
export interface ConnectAct { kind: 'connect'; area: string; photos: string[]; at: string }
export const actHash = (a: ConnectAct) => hashId(a as unknown as Json);
/** Agreement payouts: fee for the first period, compensation to the subscriber from the operator's deposit, the arbiter's fee, overage from the subscriber's deposit (only with packages). */
export const PAYOUT = { fee: 0, compensation: 1, arbiter: 2, overage: 3 } as const;
export const MT = {
  watch: 'telecom.watch', usage: 'telecom.usage', ack: 'telecom.usage.ack', acked: 'telecom.usage.acked', threshold: 'telecom.threshold', emergency: 'telecom.emergency', emergencyServices: 'telecom.emergency.services', outage: 'telecom.outage',
  probe: 'telecom.probe', probeResult: 'telecom.probe.result', claim: 'telecom.probe.claim', claimed: 'telecom.probe.claimed', cap: 'telecom.cap', capSet: 'telecom.cap.set',
} as const;
export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

export interface Guarantee { min_down_mbps: number; min_up_mbps: number; min_signal?: number; free_hours: number; per_hour: Money }
/** The unit of a package and of prices beyond it is 1 MB (10⁶ bytes); usage records are in bytes. Calls and messages are the same traffic. */
export const MB = 1e6;
/** Package in bytes or undefined — unlimited. */
export const allowanceOf = (p: TelecomPlan): number | undefined => p.allowance_mb === undefined ? undefined : p.allowance_mb * MB;
/** A plan from the catalog. allowance_mb — data package; absent — unlimited data. overage_per_mb — price per MB beyond the package. */
export interface TelecomPlan {
  code: string; kind: 'mobile' | 'home'; zone: string; period_ms: number; fee: Money;
  speed: { down_mbps: number; up_mbps: number }; priority: 'standard' | 'high'; guarantee: Guarantee;
  fair_use?: { after_gb: number; down_mbps: number };
  allowance_mb?: number; overage_per_mb?: number; max_cap?: number;
}
export const hasAllowances = (p: TelecomPlan) => p.allowance_mb !== undefined;
/** Whether usage records are needed: only for packages and fair use. */
export const metered = (p: TelecomPlan) => hasAllowances(p) || !!p.fair_use;

/** Terms: connect within activate_ms, period period_ms, claim claim_ms after the final act; the guarantee unit is hour_ms (an hour). */
export interface TelecomTiming { activate_ms: number; period_ms: number; claim_ms: number; hour_ms: number }

// ---------- payment plan ----------

/** Agreement plan. Compensation and overage come from the deposits by the final act (confirmed by the subscriber) or by the arbiter's ruling. */
export function telecomPlan(t: TelecomTiming, o: { overage: boolean; home?: boolean }): PlanPublic {
  // home internet: connection — with a meeting of the subscriber over the near channel under the technician's act
  const activated = o.home ? { cosigned: { fact: 'activated', by: 'operator', with: 'subscriber', near: true } } : { fact: 'activated', by: 'operator' };
  const disputed = { any: [{ fact: 'disputed', by: 'subscriber' }, { fact: 'disputed', by: 'operator' }] };
  const calm = { all: [{ fact: 'closing', by: 'operator' }, { fact: 'closing_ok', by: 'subscriber' }, { after: { fact: 'closing_ok', by: 'subscriber', ms: t.claim_ms } }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'subscriber',
    payouts: [
      // fee for the first period — to the operator on connection
      { to: 'operator', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'fee' }], release: { any: [activated, ruling] } },
      // compensation for hours without guarantee in the last period — to the subscriber from the operator's deposit
      { to: 'subscriber', from_deposit: 'operator', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'to_subscriber' }, { fact: 'closing', by: 'operator', field: 'compensation' }], release: { any: [calm, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: calm },
      // overage of the last period — to the operator from the subscriber's deposit (only with packages)
      ...(o.overage ? [{ to: 'operator', from_deposit: 'subscriber', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'to_operator' }, { fact: 'closing', by: 'operator', field: 'overage' }], release: { any: [calm, ruling] } }] : []),
    ],
    refund_all: { all: [{ not: activated }, { not: disputed }, { any: [{ deadline: { ms: t.activate_ms } }, { fact: 'cancel', by: 'subscriber' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** Plan for a period payment: the money goes to the operator at once. Reference to the agreement — terms.telecom, terms.period. */
export function periodPlan(): PlanPublic {
  return { payer: 'subscriber', payouts: [{ to: 'operator', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'operator' } } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
/** Start of period k (from zero). */
export const periodStart = (from: string, t: TelecomTiming, k: number) => Date.parse(from) + k * t.period_ms;
export const periodOf = (from: string, t: TelecomTiming, at: string | number) => Math.floor(((typeof at === 'number' ? at : Date.parse(at)) - Date.parse(from)) / t.period_ms);

// ---------- profile signatures ----------

const DOMAIN = { usage: 'accord/telecom-usage/v0\n', ack: 'accord/telecom-ack/v0\n', probe: 'accord/telecom-probe/v0\n', device: 'accord/telecom-device/v0\n', down: 'accord/telecom-down/v0\n', cell: 'accord/telecom-cell/v0\n' } as const;
type Signed<T> = T & { sig: string };
const bytesOf = (domain: string, o: object) => concat(utf8(domain), canonicalBytes(Object.fromEntries(Object.entries(o).filter(([k, v]) => k !== 'sig' && v !== undefined)) as Json));
const signWith = <T extends object>(keys: KeyPair, domain: string, o: T): Signed<T> => ({ ...o, sig: toB64u(signBytes(keys, bytesOf(domain, o))) });
const sigOk = (signer: Did, domain: string, o: { sig?: unknown; at?: string }, at = o.at) => { try { return typeof o.sig === 'string' && verifyBytes(signer, fromB64u(o.sig), bytesOf(domain, o), at === undefined ? { live: true } : { at }); } catch { return false; } };

/** Usage record: a portion of traffic amount (bytes), the running total for the period, prev — hash of the previous record (chain). */
export interface UsageRecord { agreement: string; period: number; seq: number; amount: number; total: number; prev: string | null; at: string }
export const signUsage = (keys: KeyPair, r: UsageRecord) => signWith(keys, DOMAIN.usage, r);
export const usageOk = (operator: Did, r: Signed<UsageRecord>) => sigOk(operator, DOMAIN.usage, r);
export const usageHash = (r: Signed<UsageRecord>) => hashId(r as unknown as Json);
/**
 * Check the chain of records of one agreement: signatures, numbers in sequence from zero, prev — hash of the previous one, the meter total in a period —
 * the sum of portions. Returns errors (empty — the chain is intact).
 */
export function usageChainErrors(operator: Did, recs: Signed<UsageRecord>[]): string[] {
  const totals = new Map<string, number>();
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (!usageOk(operator, r)) return [`record ${i}: signature`];
    if (r.seq !== i) return [`record ${i}: number ${r.seq}`];
    if (r.prev !== (i ? usageHash(recs[i - 1]!) : null)) return [`record ${i}: the chain is broken`];
    const k = String(r.period), t = (totals.get(k) ?? 0) + r.amount;
    if (r.amount <= 0 || r.total !== t) return [`record ${i}: total ${r.total}, but by portions ${t}`];
    totals.set(k, t);
  }
  return [];
}
/** The agent's reply to a record: ok — matches the device's meter within tolerance; otherwise own — the device's total. */
export interface UsageAck { agreement: string; seq: number; record: string; ok: boolean; own?: number }
export const signAck = (keys: KeyPair, a: UsageAck) => signWith(keys, DOMAIN.ack, a);
export const ackOk = (subscriber: Did, a: Signed<UsageAck>) => sigOk(subscriber, DOMAIN.ack, a);
export const within = (total: number, own: number, tolerance_bp: number) => Math.abs(total - own) <= Math.ceil(own * tolerance_bp / 10_000);

/** Measurement by the operator's probe: what it saw itself. signal and area are filled in by the operator. */
export interface ProbeResult { agreement: string; nonce: string; dir: 'down' | 'up'; bytes: number; ms: number; mbps: number; signal?: number; area: string; at: string }
export const signProbe = (keys: KeyPair, r: ProbeResult) => signWith(keys, DOMAIN.probe, r);
export const probeOk = (probe: Did, r: Signed<ProbeResult>) => sigOk(probe, DOMAIN.probe, r);
/** The device's signature under the measurement: its own result mbps for the same measurement. */
export interface DeviceSide { probe: string; mbps: number }
export const signDevice = (keys: KeyPair, d: DeviceSide) => signWith(keys, DOMAIN.device, d);
export const deviceOk = (device: Did, d: Signed<DeviceSide>) => sigOk(device, DOMAIN.device, d);
/** The measurement of both sides. */
export interface Measurement { result: Signed<ProbeResult>; device: Signed<DeviceSide> }
export function measurementErrors(m: Measurement, o: { probe: Did; device: Did; agreement: string }): string[] {
  if (!m?.result || !m.device) return ['measurement: fields'];
  if (m.result.agreement !== o.agreement) return ['the measurement is for another agreement'];
  if (!probeOk(o.probe, m.result)) return ['measurement: probe signature'];
  if (m.device.probe !== hashId(m.result as unknown as Json) || !deviceOk(o.device, m.device)) return ['measurement: device signature'];
  return [];
}
/** The device's "no connection — connection back" notes for an outage the operator does not admit (an argument for the arbiter). */
export interface Down { agreement: string; from: string; to: string }
export const signDown = (keys: KeyPair, d: Down) => signWith(keys, DOMAIN.down, d);
export const downOk = (device: Did, d: Signed<Down>) => sigOk(device, DOMAIN.down, d, d.to);

/** An outage of areas: a record in the operator's journal (without subscribers). to = null — still going on. */
export interface Outage { id: string; areas: string[]; from: string; to: string | null }

// ---------- period bill ----------

/** The time when the traffic total in the period reached the fair use threshold (by the records), or null. */
export function fairUseFrom(plan: TelecomPlan, recs: UsageRecord[], period: number): number | null {
  if (!plan.fair_use) return null;
  const r = recs.find(x => x.period === period && x.total >= plan.fair_use!.after_gb * 1e9);
  return r ? Date.parse(r.at) : null;
}
/**
 * Hours without guarantee in period k: hours of admitted outages of the area and hours with a counted measurement below the guarantee (the lower of
 * the two speeds; for mobile — with a signal no worse than the threshold; after fair use — its speed).
 * The hour number counts from the start of the agreement; one hour counts once.
 */
export function hoursWithout(o: { from: string; t: TelecomTiming; k: number; plan: TelecomPlan; area: string; outages: Outage[]; measurements: Measurement[]; usage: UsageRecord[]; now?: number }): number[] {
  const t0 = Date.parse(o.from), a = periodStart(o.from, o.t, o.k), b = a + o.t.period_ms, H = o.t.hour_ms;
  const hours = new Set<number>();
  const g = o.plan.guarantee;
  for (const x of o.outages) {
    if (!x.areas.includes(o.area)) continue;
    const s = Math.max(a, Date.parse(x.from)), e = Math.min(b, x.to ? Date.parse(x.to) : Math.min(b, o.now ?? b));
    for (let h = Math.floor((s - t0) / H); s < e && h * H + t0 < e; h++) hours.add(h);
  }
  const fair = fairUseFrom(o.plan, o.usage, o.k);
  for (const m of o.measurements) {
    const r = m.result, at = Date.parse(r.at);
    if (at < a || at >= b) continue;
    if (o.plan.kind === 'mobile' && g.min_signal !== undefined && (r.signal ?? -Infinity) < g.min_signal) continue;
    const min = r.dir === 'up' ? g.min_up_mbps : fair !== null && at >= fair ? Math.min(g.min_down_mbps, o.plan.fair_use!.down_mbps) : g.min_down_mbps;
    if (Math.min(r.mbps, m.device.mbps) < min) hours.add(Math.floor((at - t0) / H));
  }
  return [...hours].sort((x, y) => x - y);
}
export const compensationOf = (plan: TelecomPlan, hours: number) => Math.min(plan.fee.amount, Math.max(0, hours - plan.guarantee.free_hours) * plan.guarantee.per_hour.amount);
/**
 * Overage for a period by records and replies: up to the last record with the agent's reply; confirmed — the operator's total,
 * disputed — the lower of the total and the device's total with tolerance. Beyond the package — at the price per MB, no more than the cap.
 */
export function overageOf(plan: TelecomPlan, o: { cap: number; tolerance_bp: number; period: number; usage: UsageRecord[]; acks: UsageAck[] }): number {
  const allow = allowanceOf(plan), price = plan.overage_per_mb ?? 0;
  if (allow === undefined || !price) return 0;
  let billed = 0;
  for (const r of o.usage.filter(x => x.period === o.period)) {
    const a = o.acks.find(x => x.seq === r.seq);
    if (!a) continue;
    billed = a.ok ? r.total : Math.min(r.total, Math.floor((a.own ?? 0) * (10_000 + o.tolerance_bp) / 10_000));
  }
  return Math.min(o.cap, Math.ceil(Math.max(0, billed - allow) / MB) * price);
}
/**
 * How much more the operator may provide in the period: the package and the overage within the limit `cap` — by the totals of its own records.
 * `null` — no package, not limited. No price beyond the package — only the package.
 */
export function headroom(plan: TelecomPlan, o: { cap: number; period: number; usage: UsageRecord[] }): number | null {
  const allow = allowanceOf(plan);
  if (allow === undefined) return null;
  const used = o.usage.filter(r => r.period === o.period).reduce((x, r) => x + r.amount, 0);
  const price = plan.overage_per_mb ?? 0;
  const extra = price ? Math.floor(Math.max(0, o.cap) / price) * MB : 0;
  return Math.max(0, allow + extra - used);
}
export interface Bill { fee: number; overage: number; compensation: number; total: number; hours: number[] }
/** Bill for period k: the fee of period k, overage and compensation for period k−1. */
export function billOf(o: { from: string; t: TelecomTiming; k: number; plan: TelecomPlan; area: string; cap: number; tolerance_bp: number; outages: Outage[]; measurements: Measurement[]; usage: UsageRecord[]; acks: UsageAck[] }): Bill {
  const hours = hoursWithout({ ...o, k: o.k - 1 });
  const overage = overageOf(o.plan, { cap: o.cap, tolerance_bp: o.tolerance_bp, period: o.k - 1, usage: o.usage, acks: o.acks });
  const compensation = compensationOf(o.plan, hours.length);
  return { fee: o.plan.fee.amount, overage, compensation, hours, total: o.plan.fee.amount + overage - compensation };
}

// ---------- operator quotes ----------

export interface OperatorQuoteTerms {
  plan: TelecomPlan; from: string; periods: number; area: string; price: Json; timing: TelecomTiming;
  requires: { fields: string[] }; tolerance_bp: number; probe: { url: string; key: Did };
  /** Operator passport: a telecom license (telecom_license) from the registry. */
  credential: BundleT;
  operator_deposit: Money; subscriber_deposit: Money;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
}
/** Payment for period k under a telecom agreement: the bill — fee, overage and compensation for the previous period. */
export interface PeriodQuoteTerms { telecom: string; period: number; bill: Bill; deal_key: Did; pay_to: ShieldedAddress }
export interface TelecomPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as OperatorQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not connect without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}

// ---------- emergency call ----------

/** An emergency service call: an envelope from the device addressed to the service. */
export const EMERGENCY_CALL = 'emergency.call';
/**
 * Cell note: the operator signs from which area, when and from which key the call came. The service learns the location
 * of the call from the network, not from the caller's words.
 */
export interface CellNote { operator: Did; caller: Did; call: string; area: string; at: string }
export const signCell = (keys: KeyPair, n: CellNote) => signWith(keys, DOMAIN.cell, n);
export const cellOk = (n: Signed<CellNote>) => sigOk(n.operator, DOMAIN.cell, n);
