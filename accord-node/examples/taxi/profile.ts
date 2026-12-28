// Profile taxi/v0 (accord-protocol/spec/domains/taxi): payment plan, driver shift, car passport, cells, charges.
// The same for all sides of the sphere: copies in accord-node/examples/taxi, accord-agent/examples/taxi, accord-indexer/examples/taxi-indexer. ADR 0012
import { arbiterQuoteFee, distanceM, canonicalBytes, signBytes, verifyBytes, fromB64u, toB64u, utf8, concat, verifyCredentialBundle, isDid, commonArbiters, pickArbiter, verifyQuote,
  type Did, type KeyPair, type TrustView, type Credential, type Disclosure, type Json, type Offer, type Quote, type ArbiterFeeCap } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'taxi/v0';
/** Plan payouts: the fare to the car, a lateness penalty to the passenger, a no-show fee to the car. */
export const PAYOUT = { fare: 0, late: 1, no_show: 2, arbiter: 3 } as const;

export interface TaxiPolicy { grace_ms: number; free_wait_ms: number; confirm_ms: number }
export const DEFAULT_POLICY: TaxiPolicy = { grace_ms: 3 * 60_000, free_wait_ms: 5 * 60_000, confirm_ms: 30 * 60_000 };

export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Charges are calculated from the price in the same way by both sides: penalty 20% of the price, no-show fee 20%, no more than 300 ₽. */
export const feesOf = (fare: number) => ({ late_fee: Math.max(1, Math.round(fare / 5)), no_show_fee: Math.max(1, Math.min(30_000, Math.round(fare / 5))) });

// ---------- meter and paid waiting (ADR 0044) ----------

export interface Tariff { base: number; per_km: number; min: number; currency: string }
/** Price by the tariff for a distance — both for the estimate and for the meter. */
export const tariffPrice = (t: Tariff, distance_m: number) => Math.max(t.min, t.base + Math.round(t.per_km * distance_m / 1000));
/** By the meter, the estimate is locked with a margin (150%), the passenger accepts a bill up to 110% of their own mileage. */
export const METER_CAP_BP = 15_000, METER_TOLERANCE_BP = 11_000;
/** Paid waiting: after the free time — in steps at per_step, no longer than max_ms. */
export interface PaidWait { step_ms: number; per_step: number; max_ms: number }
export const waitCap = (w: PaidWait) => Math.ceil(w.max_ms / w.step_ms) * w.per_step;
/** Waiting fee — by the times of the facts "arrived" and "boarding" (both in the network), the same for both sides. */
export function waitCharge(w: PaidWait, free_wait_ms: number, arrived_at: string, met_at: string): number {
  const over = Math.min(w.max_ms, Math.max(0, Date.parse(met_at) - Date.parse(arrived_at) - free_wait_ms));
  return Math.ceil(over / w.step_ms) * w.per_step;
}
/** Mileage by points (the passenger's phone or the car). */
export const odometer = (points: Geo[]) => points.slice(1).reduce((s, g, i) => s + distanceM(points[i]!, g), 0);
/**
 * The sealed part of the quote: price (with a meter — an estimate), how much to lock (cap), paid waiting, meter tariff.
 * Without cap exactly the price is locked.
 */
export interface FareT { price: Money; cap?: number; wait?: PaidWait; tariff?: Tariff }
export const fareCap = (f: FareT) => f.cap ?? f.price.amount;

/** Grid cell of 0.01° (about a kilometre): this is how the car reports where it is and the passenger where they start. */
export const cellOf = (g: Geo) => `${Math.floor(g.lat_e6 / 10_000)}:${Math.floor(g.lon_e6 / 10_000)}`;
export const nearCells = (a: string, b: string) => { const [a1, a2] = a.split(':').map(Number), [b1, b2] = b.split(':').map(Number); return Math.abs(a1! - b1!) <= 1 && Math.abs(a2! - b2!) <= 1; };
/** Rough point — the cell centre: the exact address does not get into the request. */
export const roughOf = (g: Geo): Geo => ({ lat_e6: Math.floor(g.lat_e6 / 10_000) * 10_000 + 5_000, lon_e6: Math.floor(g.lon_e6 / 10_000) * 10_000 + 5_000 });

/**
 * Ride plan. Terms: pickup — eta + grace from the lock; free waiting — from "arrived"; confirmation — from "dropped off".
 * With an arbiter, their ruling releases any payout: the amounts come from the ruling fields car, late_fee, no_show_fee;
 * each side deposits the arbiter's fee, the loser pays (forfeit). Without a dispute the fee is cancelled.
 */
export function taxiPlan(o: { eta_s: number; policy?: TaxiPolicy; arbiter?: boolean; paid_wait_ms?: number; meter?: boolean }): PlanPublic {
  const p = o.policy ?? DEFAULT_POLICY;
  const met = { cosigned: { fact: 'met', by: 'car', with: 'passenger', near: true } };   // boarding — over the near channel (ADR 0026)
  const arrived = { fact: 'arrived', by: 'car' }, notHere = { fact: 'not_here', by: 'passenger' };
  const late = { all: [{ deadline: { ms: o.eta_s * 1000 + p.grace_ms } }, { not: met }, { not: arrived }] };
  // with paid waiting a no-show comes after the free and the paid waiting (ADR 0044)
  const noShow = { all: [{ after: { fact: 'arrived', by: 'car', ms: p.free_wait_ms + (o.paid_wait_ms ?? 0) } }, { not: met }, { not: notHere }] };
  const contest = { all: [notHere, { not: met }] };
  const cancel = { all: [{ fact: 'cancel', by: 'passenger' }, { not: arrived }] };
  const ok = { all: [met, { fact: 'ok', by: 'passenger' }] };
  const quietly = { all: [met, { after: { fact: 'dropped', by: 'car', ms: p.confirm_ms } }, { not: { fact: 'disputed', by: 'passenger' } }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  const arb = !!o.arbiter;
  const by = (field: string) => arb ? { amount_from: { fact: 'ruling', by: 'arbiter', field } } : {};
  const payouts: PlanPublic['payouts'] = [
    // meter or paid waiting: the cap is locked, the car gets the amount from "dropped off" (fare), the rest goes to the passenger
    { to: 'car', ...(o.meter || o.paid_wait_ms ? { amount_from: [...(arb ? [{ fact: 'ruling', by: 'arbiter', field: 'car' }] : []), { fact: 'dropped', by: 'car', field: 'fare' }] } : by('car')),
      release: { any: [ok, quietly, ...(arb ? [ruling] : [])] }, cancel: { any: [late, noShow] } },
    { to: 'passenger', from_deposit: 'car', ...by('late_fee'), release: arb ? { any: [late, ruling] } : late, cancel: { any: [met, noShow] } },
    { to: 'car', from_deposit: 'passenger', ...by('no_show_fee'), release: arb ? { any: [noShow, ruling] } : noShow, cancel: { any: [met, late] } },
  ] as PlanPublic['payouts'];
  if (arb) payouts.push({ to: 'arbiter', release: ruling, cancel: { any: [ok, quietly, late, noShow] }, from_deposits: true } as PlanPublic['payouts'][number]);
  return {
    payer: 'passenger', payouts, refund_all: { any: [contest, cancel] }, dispute_event: 'disputed',
    ...(arb ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- driver shift ----------

export const SHIFT_SIG_DOMAIN = 'accord/taxi-shift/v0\n';
export interface Shift { car: Did; driver: Did; from: string; until: string; credentials: BundleT[]; sig: string }
const shiftBytes = (s: Omit<Shift, 'sig'>) => concat(utf8(SHIFT_SIG_DOMAIN), canonicalBytes({ car: s.car, driver: s.driver, from: s.from, until: s.until, credentials: s.credentials } as unknown as Json));

/** The driver signs the shift with their key: "I drive this car from … until …", with the permit and medical check. */
export function signShift(driver: KeyPair, input: { car: Did; from: Date; until: Date; credentials: BundleT[] }): Shift {
  const s = { car: input.car, driver: driver.did, from: input.from.toISOString(), until: input.until.toISOString(), credentials: input.credentials };
  return { ...s, sig: toB64u(signBytes(driver, shiftBytes(s))) };
}

/** The passenger checks the shift: driver's signature, driver's passports, permit, medical check, term and car. */
export function checkShift(raw: unknown, o: { car: Did; view: TrustView; now?: Date }): { ok: true; anchor: string; until: string } | { ok: false; errors: string[] } {
  const s = raw as Shift, now = o.now ?? new Date();
  if (!s || typeof s !== 'object' || !isDid(s.driver) || typeof s.sig !== 'string' || !Array.isArray(s.credentials)) return { ok: false, errors: ['shift: { car, driver, from, until, credentials, sig }'] };
  let sig: Uint8Array;
  try { sig = fromB64u(s.sig); } catch { return { ok: false, errors: ['shift: sig'] }; }
  if (!verifyBytes(s.driver, sig, shiftBytes(s), { at: s.from })) return { ok: false, errors: ['the driver\'s signature under the shift does not verify'] };
  if (s.car !== o.car) return { ok: false, errors: ['the shift is for another car'] };
  if (Date.parse(s.from) > now.getTime() || Date.parse(s.until) <= now.getTime()) return { ok: false, errors: ['the shift is not active now'] };
  const claims: Record<string, Json> = {};
  let medicalUntil = 0;
  for (const b of s.credentials) {
    const v = verifyCredentialBundle(b, s.driver, o.view, { now });
    if (!v.ok) return { ok: false, errors: [`driver passport: ${v.errors.join('; ')}`] };
    Object.assign(claims, v.claims);
    if (v.claims.medical_ok === true) medicalUntil = Math.max(medicalUntil, Date.parse(v.credential.expires_at));
  }
  if (claims.taxi_driver !== true) return { ok: false, errors: ['the driver has no taxi permit'] };
  if (!medicalUntil) return { ok: false, errors: ['no medical check for the shift'] };
  if (Date.parse(s.until) > medicalUntil) return { ok: false, errors: ['the shift is longer than the medical check'] };
  if (typeof claims.anchor !== 'string') return { ok: false, errors: ['the driver has no anchor'] };
  return { ok: true, anchor: claims.anchor, until: s.until };
}

/** Car passport: kind vehicle, taxi permit, plate, anchor by VIN, the inspection has not expired. */
export function checkVehicle(bundle: unknown, o: { car: Did; view: TrustView; now?: Date }): { ok: true; claims: Record<string, Json>; anchor: string } | { ok: false; errors: string[] } {
  const now = o.now ?? new Date();
  const v = verifyCredentialBundle(bundle, o.car, o.view, { now });
  if (!v.ok) return v;
  if (v.credential.kind !== 'vehicle') return { ok: false, errors: ['not a car passport'] };
  const c = v.claims;
  if (c.taxi_permit !== true) return { ok: false, errors: ['no taxi permit'] };
  if (typeof c.plate !== 'string' || typeof c.anchor !== 'string') return { ok: false, errors: ['plate and anchor are required'] };
  if (typeof c.inspection_until !== 'string' || Date.parse(c.inspection_until) <= now.getTime()) return { ok: false, errors: ['the inspection has expired'] };
  return { ok: true, claims: c, anchor: c.anchor };
}

// ---------- car quote and payment ----------

/** The open part of the car's quote. The price is sealed for the passenger and the car (fare). arbiters — which arbiters the car accepts. */
export interface CarQuoteTerms {
  request: string; eta_s: number; distance_m: number; fare: Json;
  /** Paid waiting (its limit, ms), meter, pre-order — pickup time (ADR 0044). */
  paid_wait_ms?: number; meter?: boolean; at?: string;
  vehicle: BundleT; shift: Shift | null;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: boolean;
  deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the car is free again. */
  pay_by?: string;
}

// ---------- arbiter ----------

/** Default cap on the arbiter's fee: no more than 300 ₽ — each side can check it without knowing the price. */
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 2_000, max: 30_000 };
export const arbiterSeed = (request: string, carQuote: string) => `${request}|${carQuote}`;

/** Filtering and the draw are the same on both sides: common arbiters → fee within each side's cap → draw by lot. */
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}

/** The car checks the arbiter in the offer: quotes of all common arbiters are attached, the one given by the lot is chosen. */
export function checkRideArbiter(offer: Offer, carQuote: Quote, me: { arbiters: Did[]; require?: boolean }): number | null {
  const t = offer.terms as Record<string, Json>, ct = carQuote.terms as unknown as CarQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const lists = [ct.arbiters, (t.arbiter_pool ?? []) as Did[]];
  const { pool, pick } = drawArbiter({ lists, caps: [ct.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: arbiterSeed(ct.request, carQuote.id) });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  const arb = offer.roles.arbiter ?? null;
  if (arb !== pick) throw new Error(pick ? 'the arbiter must be drawn by lot among the common ones' : 'there is no suitable common arbiter — the ride goes without one');
  if (!arb) { if (me.require || ct.require_arbiter) throw new Error('we do not drive without an arbiter'); return null; }
  if (!me.arbiters.includes(arb)) throw new Error('the arbiter is not on our list');
  return fees.get(arb)!;
}
export interface TaxiPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
