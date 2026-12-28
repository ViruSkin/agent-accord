// Profile parking/v0 (accord-protocol/spec/domains/parking, ADR 0109): parking paid by time. Entry and exit are
// meetings at the gate under a time mark signed by both sides; each side calculates the bill itself by the tariff from the
// quote. The cap for the whole allowed stay is locked, the excess comes back right at exit.
// The same for both sides: copies in accord-node/examples/parking and accord-agent/examples/parking.
import { canonicalBytes, hashId, sumsAbout, toB64u,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap } from 'accord-core';
import { checkLot, type ArbiterRules, type ArbiterSeat, type PlanPublic, type ShieldedAddress, type SumOpening } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'parking/v0';
export const PAYOUT = { fee: 0, arbiter: 1 } as const;
export const MT = { mark: 'parking.mark' } as const;

/** Tariff: free minutes, price of a started step, cap per day. Travels in the quote — it cannot be changed during the stay. */
export interface Tariff { currency: string; free_ms: number; step_ms: number; per_step: number; day_ms: number; day_max: number }
/** Payment for the stay: full days — at the cap, the rest — by started steps, but no more than a day. */
export function feeOf(t: Tariff, ms: number): number {
  if (ms <= t.free_ms) return 0;
  const days = Math.floor(ms / t.day_ms), rest = ms - days * t.day_ms;
  return days * t.day_max + Math.min(t.day_max, Math.ceil(rest / t.step_ms) * t.per_step);
}
/** Cap: this much is locked for a stay of max_ms. */
export const capOf = (t: Tariff, max_ms: number) => feeOf(t, max_ms);

/** Terms: enter no later than (the space is held), stay no longer than, object to an exit without the driver's signature. */
export interface PlanParams { hold_ms: number; max_ms: number; claim_ms: number }

export function parkingPlan(p: PlanParams): PlanPublic {
  const met = (fact: string) => ({ cosigned: { fact, by: 'parking', with: 'driver', near: true } });
  const entered = met('entered'), left = met('left');
  const disputed = { any: [{ fact: 'disputed', by: 'driver' }, { fact: 'disputed', by: 'parking' }] };
  const calm = { all: [entered, left, { not: disputed }] };
  // left without confirming (phone died): the parking's bill stands if the driver stayed silent for the objection term
  const silent = { all: [entered, { after: { fact: 'left', by: 'parking', ms: p.claim_ms } }, { not: disputed }] };
  // stayed longer than allowed — the whole cap
  const overstay = { all: [entered, { deadline: { ms: p.hold_ms + p.max_ms } }, { not: { fact: 'left', by: 'parking' } }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'driver',
    payouts: [
      { to: 'parking', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'fee' }, { fact: 'left', by: 'parking', field: 'fee' }], release: { any: [calm, silent, overstay, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, silent, overstay] } },
    ],
    refund_all: { all: [{ not: entered }, { not: disputed }, { any: [{ deadline: { ms: p.hold_ms } }, { fact: 'cancel', by: 'driver' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Gate mark: entry or exit, time; at exit — the bill and the opening of the hash that goes to the network. */
export interface Mark { kind: 'entry' | 'exit'; lot: string; at: string; since?: string; fee?: number; sum?: SumOpening }
export const markId = (m: Mark): string => hashId(m as unknown as Json);
/** What the driver confirms: the mark, at exit — together with the amount hash (ADR 0107). */
export const markHash = (m: Mark): string => m.sum ? sumsAbout(markId(m), { fee: m.sum.cm }) : markId(m);

export interface QuoteTerms {
  lot: string; tariff: Tariff; plan: PlanParams; cap: number;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the reserve is given up. */
  pay_by?: string;
}
export interface ParkingPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
/** The other side checks the arbiter: the lot is among all the common ones with a suitable fee; the network draws one of them if there is a dispute. */
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): ArbiterSeat {
  const seat = checkLot(offer, [myQuote.terms as unknown as ArbiterRules], mine, DEFAULT_FEE_CAP);
  if (!seat) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  return seat;
}
