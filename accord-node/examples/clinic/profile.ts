// Профиль clinic/v0 (accord-protocol/spec/domains/clinic): приём в клинике. План оплаты, правила клиники, жребий арбитра.
// Одинаков у всех сторон: копии в accord-node/examples/clinic и accord-agent/examples/clinic. ADR 0015
import { commonArbiters, pickArbiter, canonicalBytes, toB64u, type Did, type Json, type ArbiterFeeCap, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'clinic/v0';
export interface Money { amount: number; currency: string }

/**
 * Номера выплат. Со страховой: 0 — клинике доля пациента, 1 — клинике доля страховой (её залог), 2 — клинике за неявку,
 * 3 — пациенту неустойка (залог клиники), 4 — арбитру. Без страховой номера сдвигаются: доли страховой нет.
 */
export const payoutIndex = (insured: boolean) => insured
  ? { patient: 0, insured: 1, no_show: 2, penalty: 3, arbiter: 4 } as const
  : { patient: 0, insured: -1, no_show: 1, penalty: 2, arbiter: 3 } as const;

/** Правила клиники — в её котировке: плата за неявку, неустойка за срыв приёма, бесплатная отмена, опоздание. */
export interface ClinicRules { no_show_fee: Money; penalty: Money; free_cancel_before_ms: number; late_grace_ms: number; confirm_ms: number }

/** Сроки плана (от блокировки оплаты): бесплатная отмена до, прийти до, принять до, подтверждение после приёма. */
export interface PlanParams { cancel_free_ms: number; arrive_ms: number; serve_ms: number; confirm_ms: number; insured: boolean }

export function clinicPlan(p: PlanParams): PlanPublic {
  const arrived: Cond = { cosigned: { fact: 'arrived', by: 'clinic', with: 'patient', near: true } };
  const served: Cond = { fact: 'served', by: 'clinic' };
  const disputed: Cond = { fact: 'disputed', by: 'patient' };
  const ruling: Cond = { fact: 'ruling', by: 'arbiter' };
  const clinicCancel: Cond = { all: [{ fact: 'cancelled', by: 'clinic' }, { not: arrived }] };
  // приём состоялся: пациент пришёл (встреча по ближнему каналу) и подтвердил сам — или клиника отметила приём и он молчал срок
  const done: Cond = { any: [{ all: [arrived, { fact: 'received', by: 'patient' }] }, { all: [arrived, served, { after: { fact: 'served', by: 'clinic', ms: p.confirm_ms } }, { not: disputed }] }] };
  const noShow: Cond = { all: [{ deadline: { ms: p.arrive_ms } }, { not: arrived }, { not: { fact: 'cancelled', by: 'clinic' } }] };
  // пациент пришёл, а приёма к сроку не было — вина клиники (если пациент не открыл спор — тогда решает арбитр)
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
    // бесплатная отмена пациентом — до срока из правил клиники: всё возвращается всем, кто вносил
    refund_all: { all: [{ fact: 'cancel', by: 'patient' }, { not: { deadline: { ms: p.cancel_free_ms } } }, { not: arrived }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** Сроки плана из котировки клиники: время приёма, длительность, правила; отсчёт — от момента котировки. */
export function planParams(o: { at: number; now: number; duration_ms: number; rules: ClinicRules; insured: boolean }): PlanParams {
  const start = Math.max(0, o.at - o.now);
  return { cancel_free_ms: Math.max(0, start - o.rules.free_cancel_before_ms), arrive_ms: start + o.rules.late_grace_ms,
    serve_ms: start + o.rules.late_grace_ms + o.duration_ms * 2, confirm_ms: o.rules.confirm_ms, insured: o.insured };
}

/** Что клиника запечатывает в котировке для пациента (и страховой, если пациент её назвал). */
export interface PricePart { price: Money; no_show_fee: Money; penalty: Money }
/** Доли оплаты в гарантии страховой: запечатаны для пациента, клиники и страховой. */
export interface SharePart { insured: Money; patient: Money }

export interface ClinicQuoteTerms {
  service: { code: string; title: string; category: string; specialty: string; duration_min: number };
  doctor: { id: string; name: string }; at: string;
  price: Json; rules: { free_cancel_before_ms: number; late_grace_ms: number; confirm_ms: number };
  plan: Omit<PlanParams, 'insured'>;
  insurer: Did | null;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; insurers: Did[];
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface ClinicPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- арбитр (обязателен) ----------
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export const arbiterSeed = (clinicQuote: string) => `clinic|${clinicQuote}`;
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
