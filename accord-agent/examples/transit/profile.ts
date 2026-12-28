// Profile transit/v0 (accord-protocol/spec/domains/transit, ADR 0114): city transport with a daily maximum across all operators — and nobody
// knows who rode where. In the morning the passenger locks the daily maximum and gets blind one-time tokens; a gate of any operator takes one token
// per ride; in the evening the unused ones go back and the bill is min(day_max, fare × used).
// The same for both sides: copies in accord-node/examples/transit and accord-agent/examples/transit.
import { canonicalBytes, toB64u,
  type Cond, type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type KeySet } from 'accord-core';
import { checkLot, type ArbiterRules, type ArbiterSeat, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'transit/v0';
export const PAYOUT = { fee: 0, arbiter: 1 } as const;
export const MT = { tokens: 'transit.tokens', ride: 'transit.ride', close: 'transit.close' } as const;
export const RT = { day: 'transit.day', split: 'transit.split' } as const;

/** A day of the network — a public record in its journal: one key for everybody, otherwise tokens could be told apart. */
export interface Day { day: string; ends_at: string; key: string; currency: string; fare: number; day_max: number; rides: number; operators: Did[] }
export const billOf = (d: Pick<Day, 'fare' | 'day_max'>, used: number) => Math.min(d.day_max, d.fare * used);
export const dayOk = (d: Day) => [d.fare, d.day_max, d.rides].every(x => Number.isSafeInteger(x) && x > 0) && d.rides <= 100 && d.day_max >= d.fare && typeof d.key === 'string' && Array.isArray(d.operators) && d.operators.length > 0;

/** return_by — unused tokens are taken back until then; bill_by — no bill by then, everything goes back; claim_ms — object to the bill. */
export interface PlanParams { return_by: number; bill_by: number; claim_ms: number }
export function transitPlan(p: PlanParams): PlanPublic {
  const disputed: Cond = { any: [{ fact: 'disputed', by: 'passenger' }, { fact: 'disputed', by: 'network' }] };
  const billed: Cond = { fact: 'billed', by: 'network' }, ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const calm: Cond = { all: [billed, { any: [{ fact: 'accepted', by: 'passenger' }, { after: { fact: 'billed', by: 'network', ms: p.claim_ms } }] }, { not: disputed }] };
  return {
    payer: 'passenger',
    payouts: [
      { to: 'network', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'fee' }, { fact: 'billed', by: 'network', field: 'fee' }], release: { any: [calm, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: calm },
    ],
    refund_all: { all: [{ time: { at: p.bill_by } }, { not: billed }, { not: disputed }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

export interface TransitQuoteTerms { day: Day; plan: PlanParams; arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress }
export interface TransitPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** The answer to transit.close: the bill and the tokens not taken back, each with the ride request signed by the operator, and the operator's keys. */
export interface Closing { used: number; fee: number; spent: { t: string; ride: Json; keys: KeySet }[] }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
/** The other side checks the arbiter: the lot is among all the common ones with a suitable fee; the network draws one of them if there is a dispute. */
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): ArbiterSeat {
  const seat = checkLot(offer, [myQuote.terms as unknown as ArbiterRules], mine, DEFAULT_FEE_CAP);
  if (!seat) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  return seat;
}
