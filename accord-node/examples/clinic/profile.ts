// Profile clinic/v0 (accord-protocol/spec/domains/clinic): a clinic visit. Payment plan, clinic rules, arbiter draw.
// The same for all sides: copies in accord-node/examples/clinic and accord-agent/examples/clinic. ADR 0015
import { commonArbiters, pickArbiter, canonicalBytes, toB64u, type Did, type Json, type ArbiterFeeCap, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'clinic/v0';
export interface Money { amount: number; currency: string }

/**
 * Payout numbers. With an insurer: 0 — the patient's share to the clinic, 1 — the insurer's share to the clinic (its deposit), 2 — to the clinic for a no-show,
 * 3 — penalty to the patient (the clinic's deposit), 4 — to the arbiter. Without an insurer the numbers shift: there is no insurer's share.
 */
export const payoutIndex = (insured: boolean) => insured
  ? { patient: 0, insured: 1, no_show: 2, penalty: 3, arbiter: 4 } as const
  : { patient: 0, insured: -1, no_show: 1, penalty: 2, arbiter: 3 } as const;

/** Clinic rules — in its quote: no-show fee, penalty for a failed visit, free cancellation, lateness. */
export interface ClinicRules { no_show_fee: Money; penalty: Money; free_cancel_before_ms: number; late_grace_ms: number; confirm_ms: number }

/** Plan terms (from the payment lock): free cancellation until, arrive by, see the patient by, confirmation after the visit. */
export interface PlanParams { cancel_free_ms: number; arrive_ms: number; serve_ms: number; confirm_ms: number; insured: boolean }

export function clinicPlan(p: PlanParams): PlanPublic {
  const arrived: Cond = { cosigned: { fact: 'arrived', by: 'clinic', with: 'patient', near: true } };
  const served: Cond = { fact: 'served', by: 'clinic' };
  const disputed: Cond = { fact: 'disputed', by: 'patient' };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const clinicCancel: Cond = { all: [{ fact: 'cancelled', by: 'clinic' }, { not: arrived }] };
  // the visit took place: the patient came (meeting over the near channel) and confirmed it — or the clinic marked the visit and the patient stayed silent for the term
  const done: Cond = { any: [{ all: [arrived, { fact: 'received', by: 'patient' }] }, { all: [arrived, served, { after: { fact: 'served', by: 'clinic', ms: p.confirm_ms } }, { not: disputed }] }] };
  const noShow: Cond = { all: [{ deadline: { ms: p.arrive_ms } }, { not: arrived }, { not: { fact: 'cancelled', by: 'clinic' } }] };
  // the patient came but there was no visit in time — the clinic's fault (unless the patient opened a dispute — then the arbiter decides)
  const notServed: Cond = { all: [{ deadline: { ms: p.serve_ms } }, arrived, { not: served }, { not: disputed }] };
  const clinicFault: Cond = { any: [clinicCancel, notServed] };
  const ix = payoutIndex(p.insured);
  const payouts: PlanPublic['payouts'] = [];
  payouts[ix.patient] = { to: 'clinic', amount_from: { fact: 'ruling', by: 'arbiter', field: 'clinic' }, release: { any: [done, ruling] }, cancel: { any: [noShow, clinicFault] } };
  if (p.insured) payouts[ix.insured] = { to: 'clinic', from_deposit: 'insurer', amount_from: { fact: 'ruling', by: 'arbiter', field: 'insured' }, release: { any: [done, ruling] }, cancel: { any: [noShow, clinicFault] } };
  payouts[ix.no_show] = { to: 'clinic', amount_from: { fact: 'ruling', by: 'arbiter', field: 'no_show' }, release: { any: [noShow, ruling] }, cancel: { any: [arrived, clinicCancel] } };
  payouts[ix.penalty] = { to: 'patient', from_deposit: 'clinic', amount_from: { fact: 'ruling', by: 'arbiter', field: 'penalty' }, release: { any: [clinicFault, ruling] }, cancel: { any: [done, noShow] } };
  payouts[ix.arbiter] = { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [done, noShow, clinicFault] } };
  return {
    payer: 'patient', payouts,
    // free cancellation by the patient — before the deadline in the clinic rules: everything goes back to everyone who paid in
    refund_all: { all: [{ fact: 'cancel', by: 'patient' }, { not: { deadline: { ms: p.cancel_free_ms } } }, { not: arrived }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Plan terms from the clinic's quote: visit time, duration, rules; counted from the moment of the quote. */
export function planParams(o: { at: number; now: number; duration_ms: number; rules: ClinicRules; insured: boolean }): PlanParams {
  const start = Math.max(0, o.at - o.now);
  return { cancel_free_ms: Math.max(0, start - o.rules.free_cancel_before_ms), arrive_ms: start + o.rules.late_grace_ms,
    serve_ms: start + o.rules.late_grace_ms + o.duration_ms * 2, confirm_ms: o.rules.confirm_ms, insured: o.insured };
}

/** What the clinic seals in the quote for the patient (and for the insurer, if the patient named one). */
export interface PricePart { price: Money; no_show_fee: Money; penalty: Money }
/** Payment shares in the insurer guarantee: sealed for the patient, the clinic and the insurer. */
export interface SharePart { insured: Money; patient: Money }

export interface ClinicQuoteTerms {
  service: { code: string; title: string; category: string; specialty: string; duration_min: number };
  doctor: { id: string; name: string }; at: string;
  price: Json; rules: { free_cancel_before_ms: number; late_grace_ms: number; confirm_ms: number };
  plan: Omit<PlanParams, 'insured'>;
  insurer: Did | null;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; insurers: Did[];
  deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the payment must be in the network: later the reserve is given up. */
  pay_by?: string;
}
export interface ClinicPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- arbiter (required) ----------
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export const arbiterSeed = (clinicQuote: string) => `clinic|${clinicQuote}`;
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
