// Profile utility/v0 (accord-protocol/spec/domains/utility, ADR 0103): utilities — electricity, water, gas,
// heat. Neither the supplier nor the subscriber measures usage: the meter itself signs a reading with its own key, and the meter's
// verification is confirmed by a laboratory document with a term. The price is set by the regulator in a tariff document for the supplier.
// The agreement has the subscriber's deposit and an arbiter; each period is a separate payment under the agreement (spec 05 §Recurring payments): the subscriber's
// agent takes the reading from the meter at the end of the period and pays by itself. Verification expired — the period is billed by the norm from the tariff.
// The same for both sides: copies in accord-node/examples/utility and accord-agent/examples/utility.
import { arbiterQuoteFee, commonArbiters, pickArbiter, verifyQuote, verifyDocumentPresentation, canonicalBytes, toB64u, fromB64u, signBytes, verifyBytes, concat, utf8,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type KeyPair, type TrustView } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'utility/v0';
/** Tariff: the regulator's document for a supplier (the holder is the supplier). */
export const TARIFF_TYPE = 'utility.tariff';
/** Meter verification: a laboratory document for a meter (the holder is the subscriber, the fields have the meter key and the verification term). */
export const METER_TYPE = 'utility.meter';
/** Passport claims: tariff regulator and verification laboratory. */
export const REGULATOR_CLAIM = 'tariff_regulator';
export const LAB_CLAIM = 'metrology_lab';
/** Agreement payouts: from the subscriber's deposit — the debt by the final act; the arbiter's fee. */
export const PAYOUT = { deposit: 0, arbiter: 1 } as const;
export const MT = { close: 'utility.close' } as const;
export interface Money { amount: number; currency: string }
export type Resource = 'power' | 'water' | 'gas' | 'heat';

/** Regulated tariff: unit price, fee per period, norm — how many units per period when the meter cannot be trusted. */
export interface Tariff { resource: Resource; zone: string; unit: string; per_unit: number; fixed: number; norm: number; currency: string }
/** The meter from the verification document: key, resource, metering point, verification term. */
export interface MeterInfo { meter: Did; resource: Resource; point: string; serial: string; until: string }
/** Terms: connect within connect_ms, period period_ms, objection to the final act — claim_ms. */
export interface UtilityTiming { connect_ms: number; period_ms: number; claim_ms: number }

// ---------- documents ----------

/** The supplier's tariff: signed by the regulator (an organization with tariff_regulator), for this resource and zone, valid. */
export function checkTariff(p: unknown, supplier: Did, view: TrustView, o: { resource?: Resource; zone?: string; now?: Date } = {}): { ok: true; tariff: Tariff; issued_at: string } | { ok: false; errors: string[] } {
  const v = verifyDocumentPresentation(p, supplier, view, o.now ? { now: o.now } : {});
  if (!v.ok) return v;
  if (v.document.type !== TARIFF_TYPE) return { ok: false, errors: ['this is not a tariff'] };
  if (!v.signers.some(s => s.kind === 'organization' && s.claims[REGULATOR_CLAIM] === true)) return { ok: false, errors: ['the tariff was not set by a regulator'] };
  const f = v.fields as unknown as Tariff;
  if (o.resource && f.resource !== o.resource) return { ok: false, errors: ['the tariff is for another resource'] };
  if (o.zone && f.zone !== o.zone) return { ok: false, errors: ['the tariff is for another zone'] };
  if (![f.per_unit, f.fixed, f.norm].every(x => Number.isSafeInteger(x) && x >= 0) || typeof f.currency !== 'string') return { ok: false, errors: ['tariff: fields'] };
  return { ok: true, tariff: { resource: f.resource, zone: f.zone, unit: f.unit, per_unit: f.per_unit, fixed: f.fixed, norm: f.norm, currency: f.currency }, issued_at: v.document.issued_at };
}
export const TARIFF_FIELDS = ['resource', 'zone', 'unit', 'per_unit', 'fixed', 'norm', 'currency'];
/** The subscriber's meter: the verification is signed by a laboratory (an organization with metrology_lab), its term is the document's term. */
export function checkMeter(p: unknown, holder: Did, view: TrustView, o: { resource?: Resource; now?: Date } = {}): { ok: true; meter: MeterInfo } | { ok: false; errors: string[] } {
  const v = verifyDocumentPresentation(p, holder, view, o.now ? { now: o.now } : {});
  if (!v.ok) return v;
  if (v.document.type !== METER_TYPE) return { ok: false, errors: ['this is not a verification document'] };
  if (!v.signers.some(s => s.kind === 'organization' && s.claims[LAB_CLAIM] === true)) return { ok: false, errors: ['the verification was not signed by a laboratory'] };
  const f = v.fields as unknown as MeterInfo;
  if (o.resource && f.resource !== o.resource) return { ok: false, errors: ['the meter is for another resource'] };
  if (typeof f.meter !== 'string' || typeof f.point !== 'string') return { ok: false, errors: ['verification: fields'] };
  return { ok: true, meter: { meter: f.meter, resource: f.resource, point: f.point, serial: String(f.serial), until: v.document.expires_at } };
}
export const METER_FIELDS = ['meter', 'resource', 'point', 'serial'];

// ---------- readings ----------

const DOMAIN = 'accord/utility-reading/v0\n';
/** Meter reading: the running total value in tariff units, the number seq, the time. Signed by the meter itself. */
export interface Reading { meter: Did; seq: number; value: number; at: string; sig: string }
const readingBytes = (r: Omit<Reading, 'sig'>) => concat(utf8(DOMAIN), canonicalBytes({ meter: r.meter, seq: r.seq, value: r.value, at: r.at }));
export const signReading = (keys: KeyPair, r: Omit<Reading, 'sig' | 'meter'>): Reading => ({ meter: keys.did, ...r, sig: toB64u(signBytes(keys, readingBytes({ meter: keys.did, ...r }))) });
export function readingOk(r: unknown): r is Reading {
  const x = r as Reading;
  try { return !!x && typeof x.sig === 'string' && Number.isSafeInteger(x.seq) && Number.isSafeInteger(x.value) && x.value >= 0 && !Number.isNaN(Date.parse(x.at)) && verifyBytes(x.meter, fromB64u(x.sig), readingBytes(x), { at: x.at }); } catch { return false; }
}
/** A meter is a device with its own key: it counts usage and signs a reading on request. */
export class Meter {
  private seq = 0;
  constructor(readonly keys: KeyPair, private value = 0) {}
  get did() { return this.keys.did; }
  add(units: number) { this.value += units; }
  read(): Reading { return signReading(this.keys, { seq: this.seq++, value: this.value, at: new Date().toISOString() }); }
}

// ---------- bill ----------

/** A reading is trusted when it is signed by the agreement's meter and taken within the verification term. */
export const verified = (r: Reading, meter: Did, until: string) => r.meter === meter && Date.parse(r.at) <= Date.parse(until);
/** Period bill: fee + units by the meter (since the last accepted reading) or by the norm. */
export interface Bill { fixed: number; units: number; by: 'meter' | 'norm'; per_unit: number; total: number }
export function billOf(t: Tariff, base: Reading | null, r: Reading, meter: Did, until: string): Bill {
  const ok = verified(r, meter, until) && !!base && base.meter === r.meter && r.seq > base.seq && r.value >= base.value;
  const units = ok ? r.value - base!.value : t.norm;
  return { fixed: t.fixed, units, by: ok ? 'meter' : 'norm', per_unit: t.per_unit, total: t.fixed + units * t.per_unit };
}
/** Which reading to count from next: an accepted one — from it; one taken without verification — from none (the norm applies until a new verification). */
export const nextBase = (r: Reading, meter: Did, until: string): Reading | null => verified(r, meter, until) ? r : null;
/** A new verification after a gap: the previous reading is no longer trusted — counting restarts from the first reading after it. */
export const renewBase = (base: Reading | null, oldUntil: string, at: string): Reading | null => Date.parse(oldUntil) < Date.parse(at) ? null : base;
/** Periods started by the moment at. */
export const started = (from: string, t: UtilityTiming, at: string) => Math.max(1, Math.ceil((Date.parse(at) - Date.parse(from)) / t.period_ms));
/** End of period k (from zero). */
export const periodEnd = (from: string, t: UtilityTiming, k: number) => Date.parse(from) + (k + 1) * t.period_ms;
/**
 * Debt at the end: the fee for started unpaid periods and the usage from the last accepted reading to the final one
 * (without verification — the norm for each such period).
 */
export function finalDebt(t: Tariff, base: Reading | null, r: Reading, meter: Did, until: string, unpaid: number): number {
  const ok = verified(r, meter, until) && !!base && r.seq > base.seq && r.value >= base.value;
  return t.fixed * unpaid + (ok ? r.value - base!.value : t.norm * unpaid) * t.per_unit;
}
/** The subscriber's deposit: two periods by the norm. */
export const depositOf = (t: Tariff) => 2 * (t.fixed + t.norm * t.per_unit);

// ---------- payment plan ----------

/** Agreement plan: from the deposit the supplier gets only the debt by the final act (the subscriber confirmed or stayed silent) or by the arbiter's ruling. */
export function utilityPlan(t: UtilityTiming): PlanPublic {
  const connected = { fact: 'connected', by: 'supplier' };
  const disputed = { any: [{ fact: 'disputed', by: 'subscriber' }, { fact: 'disputed', by: 'supplier' }] };
  const calm = { all: [{ fact: 'final', by: 'supplier' }, { fact: 'final_ok', by: 'subscriber' }, { not: disputed }] };
  const silent = { all: [{ fact: 'final', by: 'supplier' }, { after: { fact: 'final', by: 'supplier', ms: t.claim_ms } }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'subscriber',
    payouts: [
      { to: 'supplier', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'debt' }, { fact: 'final', by: 'supplier', field: 'debt' }], release: { any: [calm, silent, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, silent] } },
    ],
    refund_all: { all: [{ not: connected }, { not: disputed }, { any: [{ deadline: { ms: t.connect_ms } }, { fact: 'cancel', by: 'subscriber' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** Plan for a period payment: the money goes to the supplier at once. Reference to the agreement — terms.utility, terms.period. */
export function periodPlan(): PlanPublic {
  return { payer: 'subscriber', payouts: [{ to: 'supplier', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'supplier' } } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- quotes ----------

export interface SupplierQuoteTerms {
  resource: Resource; zone: string; point: string; from: string; timing: UtilityTiming;
  tariff: Json; meter: Did; until: string; base: Reading; deposit: Money;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the reserve is given up. */
  pay_by?: string;
}
/** Payment for period k: the reading at the end of the period, the tariff (the regulator's document valid now), the bill. */
export interface PeriodQuoteTerms { utility: string; period: number; reading: Reading; tariff: Json; bill: Bill; deal_key: Did; pay_to: ShieldedAddress }
export interface UtilityPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as SupplierQuoteTerms;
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
