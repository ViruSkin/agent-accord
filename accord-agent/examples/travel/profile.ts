// Profile travel/v0 (accord-protocol/spec/domains/travel, ADR 0112): a seat on a flight, a train or a coach. Whether the trip left and
// arrived, and how late, is said by the stations — one common fact in the network for everybody on board; the carrier says nothing about
// it. Compensation for lateness and cancellation is the carrier's deposit in the deal, a missed connection returns the fare of the next leg.
// The same for both sides: copies in accord-node/examples/travel and accord-agent/examples/travel.
import { arbiterQuoteFee, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, hashId, postedTopic, toB64u,
  type Cond, type Credential, type Did, type Disclosure, type Json, type Offer, type Quote, type ArbiterFeeCap } from 'accord-core';
import { hex, condCommitment, assetField, unhex, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'travel/v0';
export const MAX_TIERS = 3;
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** What a station posts about: this trip at this station, by the timetable. Whoever refers to it computes the same topic. */
export interface Call { trip: string; station: string; what: 'departure' | 'arrival'; at: string }
export const callTopic = (c: Call): string => postedTopic({ travel: { trip: c.trip, station: c.station, what: c.what, at: c.at } });
/** The station's word: how late in whole minutes, or cancelled — then there is no late_min. */
export type CallValues = { late_min: number } | { cancelled: 1 };

/** Compensation step: arriving late_min or more late adds amount; a cancelled trip pays all the steps. */
export interface Tier { late_min: number; amount: number }
/** Whose arrival this seat depends on: later than max_late_min — the fare comes back in full. */
export interface Connection { by: Did; call: Call; max_late_min: number }
export interface PlanParams {
  departure: { by: Did; call: Call }; arrival: { by: Did; call: Call };
  /** Leaving later than this, whoever has not boarded gets the fare back. */
  refund_late_min: number;
  tiers: number[];
  /** Free cancellation until this moment. */
  cancel_until: number;
  /** The carrier's deposit for the compensation is due this long after the payment. */
  deposit_ms: number;
  /** After the arrival there is this much time to object. */
  claim_ms: number;
  /** The stations are silent by this moment: whoever boarded has travelled, the rest get their money back. */
  silent_at: number;
  /** The hidden condition of the deposit (compCommit). */
  commit: string;
  connection?: Connection;
}
export const tiersOk = (t: Tier[]) => Array.isArray(t) && t.length <= MAX_TIERS
  && t.every((x, i) => Number.isSafeInteger(x.late_min) && x.late_min > (t[i - 1]?.late_min ?? 0) && Number.isSafeInteger(x.amount) && x.amount > 0);
export const compTotal = (t: Tier[]) => t.reduce((s, x) => s + x.amount, 0);
export const compCommit = (currency: string, total: number, salt: string): string => hex(condCommitment(BigInt(total), assetField(currency), unhex(salt)));
/** Payout numbers: the fare, the compensation steps, the arbiter's fee. */
export const payoutsOf = (tiers: number) => ({ fare: 0, comp: (i: number) => 1 + i, arbiter: 1 + tiers });

export function travelPlan(p: PlanParams): PlanPublic {
  const said = (c: { by: Did; call: Call }, x: { field: string; min?: number; ms?: number }): Cond => ({ posted: { by: c.by, topic: callTopic(c.call), ...x } });
  const boarded: Cond = { cosigned: { fact: 'boarded', by: 'carrier', with: 'passenger', near: true } };
  const cancelled: Cond = { any: [said(p.departure, { field: 'cancelled', min: 1 }), said(p.arrival, { field: 'cancelled', min: 1 })] };
  const disputed: Cond = { any: [{ fact: 'disputed', by: 'passenger' }, { fact: 'disputed', by: 'carrier' }] };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const calm: Cond = { all: [said(p.arrival, { field: 'late_min', ms: p.claim_ms }), { not: cancelled }, { not: disputed }] };
  const silent: Cond = { all: [{ time: { at: p.silent_at } }, { not: said(p.arrival, { field: 'late_min' }) }, { not: cancelled }, { not: disputed }] };
  const stayed = (c: Cond): Cond => ({ all: [c, { not: boarded }] });
  const field = (f: string) => [{ fact: 'ruling', by: 'arbiter', field: f }];
  const c = p.connection;
  return {
    payer: 'passenger',
    payouts: [
      { to: 'carrier', amount_from: field('fare'), release: { any: [calm, { all: [silent, boarded] }, ruling] }, cancel: cancelled },
      ...p.tiers.map((late, i) => ({ to: 'passenger', from_deposit: 'carrier', amount_from: field(`comp_${i}`),
        release: { any: [cancelled, { all: [boarded, said(p.arrival, { field: 'late_min', min: late })] }, ruling] }, cancel: { any: [calm, silent] } })),
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, silent, { all: [cancelled, { not: disputed }] }] } },
    ],
    refund_all: { any: [
      { all: [{ fact: 'cancel', by: 'passenger' }, { not: { time: { at: p.cancel_until } } }, { not: boarded }] },
      ...(p.tiers.length ? [stayed({ all: [{ deadline: { ms: p.deposit_ms } }, { not: { deposited: { by: 'carrier', min: 1, commit: p.commit } } }] })] : []),
      stayed(said(p.departure, { field: 'late_min', min: p.refund_late_min })),
      ...(c ? [stayed({ any: [said(c, { field: 'late_min', min: c.max_late_min + 1 }), said(c, { field: 'cancelled', min: 1 })] })] : []),
      stayed(silent),
      { fact: 'refund', by: 'carrier' },
    ] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
/** What the passenger confirms at the door: boarding exactly this trip. */
export const boardingHash = (departure: Call): string => hashId({ boarding: { trip: departure.trip, station: departure.station, at: departure.at } });

export interface TravelQuoteTerms {
  trip: string; fare: number; currency: string; tiers: Tier[]; salt: string; plan: PlanParams;
  /** Passports of the stations: the claim `station` is the station's code. */
  stations: Record<string, BundleT>;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the seat is on sale again. */
  pay_by?: string;
}
export interface TravelPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as TravelQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}
