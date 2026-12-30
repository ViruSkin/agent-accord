// Profile parcel/v0 (accord-protocol/spec/domains/parcel, ADR 0113): a parcel goes through several hands — couriers, a sorting line, a
// parcel locker. Every hand-over is a meeting under an act (seal, weight, defects). The declared value is answered for by the deposit of whoever holds the
// parcel: handed it on — free of it, did not in time — it goes to the sender. A locker is a holder like the others, only a device.
// The same for both sides: copies in accord-node/examples/parcel and accord-agent/examples/parcel.
import { canonicalBytes, hashId, toB64u,
  type Cond, type Did, type Fact, type Json, type Offer, type ArbiterFeeCap } from 'accord-core';
import { checkLot, type ArbiterSeat, type ArbiterRules, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'parcel/v0';
export const MAX_LEGS = 3;
export const MT = { act: 'parcel.act' } as const;
export const legRole = (i: number) => `leg_${i + 1}`;
/** Everyone who holds the parcel, in order: the sender, the legs, the recipient. */
export const handsOf = (legs: number): string[] => ['sender', ...Array.from({ length: legs }, (_, i) => legRole(i)), 'recipient'];
/** Payout numbers: a fare and a value per leg, the arbiter's fee. */
export const payoutsOf = (legs: number) => ({ fare: (i: number) => i, value: (i: number) => legs + i, arbiter: 2 * legs });

/** pickup_ms — hand over to the first leg, from the payment; legs — how long each may hold the parcel; storage_ms — wait for the recipient after "ready"; claim_ms — object after a hand-over;
 * paid_by — the recipient has it collected and pays; without it the sender pays. */
export interface PlanParams { pickup_ms: number; legs: number[]; storage_ms: number; claim_ms: number; paid_by?: 'recipient' }
/** Whoever pays for the way makes the offer and gets the declared value if the parcel is lost. */
export const payerOf = (p: PlanParams): 'sender' | 'recipient' => p.paid_by ?? 'sender';

export function parcelPlan(p: PlanParams): PlanPublic {
  const n = p.legs.length, hands = handsOf(n), last = legRole(n - 1), payer = payerOf(p);
  if (payer !== 'sender' && payer !== 'recipient') throw new Error('paid_by: the recipient or nothing');
  const passed = (i: number): Cond => ({ cosigned: { fact: 'passed', by: hands[i]!, with: hands[i + 1]!, near: true } });
  const returned: Cond = { cosigned: { fact: 'returned', by: last, with: 'sender', near: true } };
  const out: Cond = { any: [passed(n), returned] };
  const disputed: Cond = { any: hands.map(by => ({ fact: 'disputed', by })) };
  const calmly = (c: Cond, fact: string, by: string, accepted?: string): Cond => ({ all: [c, accepted ? { any: [{ fact: 'accepted', by: accepted }, { after: { fact, by, ms: p.claim_ms } }] } : { after: { fact, by, ms: p.claim_ms } }, { not: disputed }] });
  const ready: Cond = { fact: 'ready', by: last };
  // delivered or given back to the sender; or waited for the recipient long enough — the parcel stays where it is
  const ended: Cond = { any: [calmly(passed(n), 'passed', last, 'recipient'), calmly(returned, 'returned', last, 'sender'),
    { all: [passed(n - 1), ready, { after: { fact: 'ready', by: last, ms: p.storage_ms } }, { not: out }, { not: disputed }] }] };
  const done = (i: number): Cond => i === n - 1 ? ended : calmly(passed(i + 1), 'passed', legRole(i));
  const lost = (i: number): Cond => ({ all: [passed(i), { after: { fact: 'passed', by: hands[i]!, ms: p.legs[i]! } }, ...(i === n - 1 ? [{ not: ready }, { not: out }] : [{ not: passed(i + 1) }]), { not: disputed }] });
  const lostBy = (k: number): Cond => ({ any: Array.from({ length: k }, (_, i) => lost(i)) });
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const field = (f: string) => [{ fact: 'ruling', by: 'arbiter', field: f }];
  return {
    payer,
    payouts: [
      ...p.legs.map((_, i) => ({ to: legRole(i), amount_from: field(`fare_${i + 1}`), release: { any: [done(i), ruling] }, cancel: lostBy(i + 1) })),
      ...p.legs.map((_, i) => ({ to: payer, from_deposit: legRole(i), amount_from: field(`value_${i + 1}`), release: { any: [lost(i), ruling] }, cancel: i ? { any: [done(i), lostBy(i)] } : done(i) })),
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [ended, lostBy(n)] } },
    ],
    refund_all: { all: [{ not: passed(0) }, { not: disputed }, { any: [{ deadline: { ms: p.pickup_ms } }, { fact: 'cancel', by: payer }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Hand-over act: drawn up by the giver, checked by the taker against the parcel itself. Hash — in the taker's signature. */
export interface Act { parcel: string; from: string; to: string; seal: string; weight_g: number; defects: string[]; at: string }
export const actHash = (a: Act): string => hashId(a as unknown as Json);
/** The taker's check before signing: the act is for this hand-over, and the giver has not recorded it earlier without us (the terms count from it). */
export function takeErrors(id: string, a: Act, from: string, to: string, facts: Fact[]): string[] {
  const e: string[] = [];
  if (a.parcel !== id || a.from !== from || a.to !== to) e.push('the act is for another hand-over');
  if (typeof a.seal !== 'string' || !a.seal || !Number.isSafeInteger(a.weight_g) || a.weight_g <= 0 || !Array.isArray(a.defects)) e.push('act: seal, weight, defects');
  if (facts.some(f => f.role === from && (f.event === 'passed' || f.event === 'returned'))) e.push('the giver has already recorded a hand-over');
  return e;
}

/** A leg's quote: the stretch, the fare, how long it holds the parcel; the last one also stores it. */
export interface LegQuoteTerms {
  from: string; to: string; weight_g: number; value: number; fare: number; currency: string; hold_ms: number; storage_ms: number; claim_ms: number;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
}
/** The quote of the side that does not pay: "I am expecting this parcel" (as — "I am giving it") and the key for the meeting. */
export interface RecipientQuoteTerms { expects: { weight_g: number }; as?: 'sender'; deal_key: Did }
export interface ParcelPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** The agreement: the plan from the quotes; urls — where to send the acts; door — sealed for the last leg only. */
export interface ParcelTerms { parcel: { weight_g: number; value: number }; plan: PlanParams; urls: Record<string, string>; door?: Json; payment: ParcelPayment }

// ---------- arbiter (required) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
/** The lot is among the arbiters common to the sender and all the legs. */
export function checkArbiter(offer: Offer, mine: Did[]): ArbiterSeat {
  const legs = Object.keys(offer.roles).filter(r => r.startsWith('leg_')).sort();
  const seat = checkLot(offer, legs.map(r => offer.quotes.find(q => q.issuer === offer.roles[r])!.terms as unknown as ArbiterRules), mine, DEFAULT_FEE_CAP);
  if (!seat) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  return seat;
}
